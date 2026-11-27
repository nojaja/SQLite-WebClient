// SQLite モジュールをインポート
import init, * as embeddingWasmPkg from '@nojaja/sqlite-vec1-embeddinggemma2-wasm';
import * as sourceMapSupport from 'source-map-support';

const sqlite3EmbeddingWorkerPromiser = (embeddingWasmPkg as unknown as {
  sqlite3EmbeddingWorkerPromiser?: (config?: Record<string, unknown>) => Promise<
    (type: string, args?: Record<string, unknown>) => Promise<{ result: { dbId?: string; resultRows?: unknown[][] } }>
  >;
}).sqlite3EmbeddingWorkerPromiser;
import path from 'path';
import * as fs from 'fs';
import { splitQuery, sqliteSplitterOptions } from 'dbgate-query-splitter';

//デバッグ用のsourceMap設定
sourceMapSupport.install();

/** sqlite3 WASM ステートメント型 */
interface Sqlite3Stmt {
  getColumnNames: () => string[];
  get: (i: number) => unknown;
  pointer: unknown;
  bind: (...args: unknown[]) => unknown;
  _bind: (...args: unknown[]) => unknown;
  _owner: SQLiteManager;
  getRowAsObject: () => Record<string, unknown>;
  getAsObject: () => Record<string, unknown>;
  step: () => boolean;
  reset: () => void;
  finalize: () => void;
}

/** sqlite3 OO1 DB インスタンス */
interface Sqlite3OoDb {
  prepare: (sql: string) => Sqlite3Stmt;
  exec: (args: { sql: string; bind?: unknown; rowMode?: string; callback?: (row: Record<string, unknown>) => void } | string, bind?: unknown) => Array<{ columns: string[]; values: unknown[][] }>;
  close: () => void;
  changes?: () => number;
  selectValue?: (sql: string, bind?: unknown) => unknown;
  createFunction?: (name: string, func: (...args: unknown[]) => unknown, opts?: { arity?: number; directOnly?: boolean }) => void;
}

/** sqlite3 WASM CAPI サブセット */
interface Sqlite3Capi {
  sqlite3_js_posix_create_file?: (name: string, data: Uint8Array, size?: number) => void;
  sqlite3_js_vfs_create_file?: (vfs: string, name: string, data: Uint8Array, size: number) => void;
  sqlite3_js_db_export: (db: Sqlite3OoDb) => Uint8Array;
  sqlite3_bind_parameter_index: (ptr: unknown, name: string) => number;
}

/** sqlite3 OO1 ファクトリー */
interface Sqlite3Oo1 {
  DB: new (filename: string, mode: string) => Sqlite3OoDb;
}

/** sqlite3 WASM インスタンス */
interface Sqlite3Instance {
  capi: Sqlite3Capi;
  oo1: Sqlite3Oo1;
}


/**
 * SQLite WASM の初期化、接続管理、クエリ実行を担当するマネージャー。
 */
class SQLiteManager {
  print: (...args: unknown[]) => void;
  printErr: (...args: unknown[]) => void;
  sqlite3: Sqlite3Instance | null;
  original: { db: Partial<Sqlite3OoDb> };
  db: Sqlite3OoDb | null;
  currentFilename: string;
  _attachedFiles: Record<string, string>;
  private _embeddingCache: Map<string, Uint8Array>;
  private static _promiserInstance: ((type: string, args?: Record<string, unknown>) => Promise<{ result: { dbId?: string; resultRows?: unknown[][] } }>) | null = null;
  private static _promiserDbId: string | null = null;
  private static _promiserPromise: Promise<void> | null = null;

  /**
   * SQLiteManagerインスタンスを初期化して返す。
   * @param data 初期データ（null の場合は空 DB）
   * @param options 初期化オプション
   * @returns 初期化済み SQLiteManager インスタンス
   */
  static async initialize(data: Uint8Array | null, options: Record<string, unknown> = {}) {
    // SQLite モジュールを初期化
    // Ensure global.window is set to simulate browser environment for wasm
    if (typeof window === 'undefined') {
      (global as Record<string, unknown>).window = {};
    }

    // Dynamically import sqlite3 wasm module on first call
    let sqlite3: Sqlite3Instance | null = null;
    if (options.env === 'node' && typeof process !== 'undefined') {
      // Load sqlite3.wasm from dist or pkg output directory
      const isPkg = (process as unknown as Record<string, unknown>).pkg !== undefined;
      const wasmPath = isPkg
        ? path.join(path.dirname(process.execPath), 'sqlite3.wasm')
        : path.join(__dirname, 'sqlite3.wasm');
      const wasmBinary = fs.readFileSync(wasmPath);
      // Initialize wasm module
      sqlite3 = await (init as unknown as (opts: Record<string, unknown>) => Promise<Sqlite3Instance>)({
        print: options.print || (() => { }),
        printErr: options.printErr || (() => { }),
        wasmBinary,
        /**
         * WASMモジュールをインスタンス化するコールバック。
         * @param imports WebAssembly インポートオブジェクト
         * @param successCallback 成功時コールバック
         * @returns インスタンス化結果オブジェクト
         */
        instantiateWasm: (imports: WebAssembly.Imports, successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => {
          WebAssembly.instantiate(wasmBinary, imports)
            .then(({ instance, module }) => successCallback(instance, module));
          return {};
        }
      });
    } else { // ブラウザ環境
      /**
       * WASM ファイルの解決先パスを決定するハンドラ
       * @param file ファイル名
       * @returns 解決後の URL パス
       */
      const defaultLocateFile = (file: string) => {
        if (file === 'sqlite3.wasm') {
          return '/sqlite3.wasm';
        }
        return file;
      };
      const initOpts: Record<string, unknown> = {
        print: options.print || (() => { }),
        printErr: options.printErr || (() => { }),
        locateFile: options.locateFile || defaultLocateFile
      };
      if (options.embedding) {
        initOpts.embedding = options.embedding;
      }
      try {
        sqlite3 = await (init as unknown as (opts: Record<string, unknown>) => Promise<Sqlite3Instance>)(initOpts);
      } catch (err) {
        if (initOpts.embedding) {
          console.warn('推論セッション初期化に失敗したため、基本モードで起動します:', err);
          delete initOpts.embedding;
          sqlite3 = await (init as unknown as (opts: Record<string, unknown>) => Promise<Sqlite3Instance>)(initOpts);
        } else {
          throw err;
        }
      }
    }

    const sqlite3Instance = new SQLiteManager(sqlite3, options);
    await sqlite3Instance.setupEnvironment(data);
    return sqlite3Instance;
  }

  /**
   * SQLiteManager を構築する。
   * @param sqlite3 sqlite3 WASMモジュール
   * @param options オプション（print, printErr など）
   */
  constructor(sqlite3: Sqlite3Instance, options: Record<string, unknown> = {}) {
    this.print = (options.print as ((...args: unknown[]) => void) | undefined) || (() => { });
    this.printErr = (options.printErr as ((...args: unknown[]) => void) | undefined) || (() => { });
    this.sqlite3 = sqlite3;
    this.original = { db: {} };
    this.db = null;
    this.currentFilename = '';
    this._attachedFiles = {};
    this._embeddingCache = new Map();
  }



  /**
   * DB ファイル作成
   *
   * Uint8Array を SQLite 側の仮想ファイルとして登録する。
   * 新しい POSIX API を優先し、旧 API は後方互換のためにのみ利用する。
   *
   * @param filename 登録する DB ファイル名
   * @param data DB バイナリ
   */
  private createDbFile(filename: string, data: Uint8Array) {
    if (this.sqlite3.capi.sqlite3_js_posix_create_file) {
      this.sqlite3.capi.sqlite3_js_posix_create_file(filename, data, data.length);
      return;
    }
    if (this.sqlite3.capi.sqlite3_js_vfs_create_file) {
      this.sqlite3.capi.sqlite3_js_vfs_create_file('unix', filename, data, data.length);
      return;
    }
    throw new Error('利用可能な SQLite ファイル作成 API が見つかりません');
  }

  /**
   * SQLite 実行環境を作成し、prepare/exec の拡張を再設定する。
   * @param data 初期化に使うデータベース内容
   * @returns Promise that resolves when setup is complete
   */
  async setupEnvironment(data: Uint8Array | null) {
    // ファイル名生成
    this.currentFilename = 'dbfile_' + ((0xffffffff * Math.random()) >>> 0);
    if (data && data.length) {
      this.createDbFile(this.currentFilename, data);
    }
    // データベースを作成
    this.db = new this.sqlite3.oo1.DB(this.currentFilename, 'c');
    // 接続を張り直したら attached 管理も初期化する
    this._attachedFiles = {};

    // sqlite3_instanceにoriginalプロパティを作成
    this.original = { db: {} };
    // 元のprepareメソッドを保存
    this.original.db.prepare = this.db.prepare;
    this.original.db.exec = this.db.exec;

    /**
     * db.prepareをオーバーライドして、SQLiteManagerのカスタマイズを適用
     * @param sql SQL 文字列
     * @returns カスタマイズ済みステートメントオブジェクト
     */
    this.db.prepare = (sql: string) => {
      // 元のprepareメソッドを呼び出し
      const stmt = this.original.db.prepare.call(this.db, sql);

      /**
       * SQLiteManagerのカスタマイズを適用
       */
      const boundGetRowAsObject = this.getRowAsObject.bind(this, stmt);
      stmt.getRowAsObject = boundGetRowAsObject;
      stmt.getAsObject = boundGetRowAsObject;
      stmt._bind = stmt.bind;
      /**
       * SQLite 用の bind を前処理付きで差し替える。
       * @param args バインドする引数
       * @returns バインド結果
       */
      function bindWithPreprocessing(...args: unknown[]) {
        return stmt._owner.bind(stmt, ...args);
      }
      stmt._owner = this;
      stmt.bind = bindWithPreprocessing;
      return stmt;
    };


    /**
     * db.execをオーバーライドして結果を配列形式で返す。
     * @param sqlOrOpts SQL 文字列 または オプションオブジェクト
     * @param maybeBind バインドパラメータ
     * @returns クエリ実行結果の配列
     */
    this.db.exec = (sqlOrOpts: string | { sql: string; bind?: unknown }, maybeBind?: unknown) => {
      const sql = typeof sqlOrOpts === 'object' ? sqlOrOpts.sql : sqlOrOpts;
      const bind = typeof sqlOrOpts === 'object' && 'bind' in sqlOrOpts ? sqlOrOpts.bind : maybeBind;
      const results: unknown[][] = [];
      let columnNames: string[] = [];
      /**
       * 各行を配列形式で収集する。
       * @param row 取得した 1 行分のデータ
       */
      function collectExecRow(row: Record<string, unknown>) {
        columnNames = Array.from(new Set([...columnNames, ...Object.keys(row)]));
        results.push(Object.values(row));
      }
      this.original.db.exec.call(this.db, {
        sql,
        bind,
        rowMode: 'object',
        callback: collectExecRow,
      });
      return [{ columns: columnNames, values: results }];
    };

    this.registerEmbeddingUdfs();
  }

  /**
   * 複数文を含む SQL 文字列を文ごとに分割する。
   * @param sql 分割対象の SQL 文字列
   * @returns 分割された SQL 文の配列
   */
  splitStatements(sql: string): string[] {
    // dbgate-query-splitterでSQL文を分割
    return splitQuery(sql, sqliteSplitterOptions) as unknown as string[];
  }

  /**
   * ヘルパーメソッド：行データをオブジェクトとして取得
   * @param stmt SQLite ステートメントオブジェクト
   * @returns 列名をキーとした行データオブジェクト
   */
  getRowAsObject(stmt: Sqlite3Stmt) {
    const obj: Record<string, unknown> = {};
    const columnNames = stmt.getColumnNames();
    for (let i = 0; i < columnNames.length; i++) {
      obj[columnNames[i]] = stmt.get(i);
    }
    return obj;
  }

  /**
   * プレフィックスのないキーに対応するバインドパラメータ名を解決する。
   * @param pointer ステートメントポインタ
   * @param key キー名
   * @returns 解決されたパラメータキー
   */
  private resolveParamKey(pointer: unknown, key: string): string {
    const prefixes = ['$', ':', '@'];
    for (const prefix of prefixes) {
      if (this.sqlite3?.capi?.sqlite3_bind_parameter_index(pointer, `${prefix}${key}`) !== 0) {
        return `${prefix}${key}`;
      }
    }
    return `$${key}`;
  }

  /**
   * ヘルパーメソッド：バインドオブジェクトをフィルタリングしてバインドする
   * @param stmt SQLite ステートメントオブジェクト
   * @param bindObject バインドするオブジェクト
   * @returns フィルタリング済みバインドオブジェクト
   */
  filteredBindObject(stmt: Sqlite3Stmt, bindObject: unknown) {
    if (!bindObject || typeof bindObject !== 'object') {
      return bindObject;
    }

    const candidates: [string, unknown][] = Object.entries(bindObject).map(([key, value]) => {
      const isPrefixed = key.startsWith('$') || key.startsWith(':') || key.startsWith('@');
      const paramKey = isPrefixed ? key : this.resolveParamKey(stmt.pointer, key);
      return [paramKey, value];
    });

    return Object.fromEntries(
      candidates.filter(([key]) => this.sqlite3?.capi?.sqlite3_bind_parameter_index(stmt.pointer, key) !== 0)
    );
  }

  /**
   * ステートメントにパラメータをバインドする。
   * @param stmt SQLite ステートメントオブジェクト
   * @param args バインドする引数
   * @returns バインド結果
   */
  bind(stmt: Sqlite3Stmt, ...args: unknown[]) {
    stmt.reset();
    if (args.length === 1 && args[0] && typeof args[0] === 'object') {
      const bindObject = this.filteredBindObject(stmt, args[0]);
      return stmt._bind.apply(stmt, [bindObject]);
    }
    return stmt._bind.apply(stmt, args);
  }

  /**
   * エラーオブジェクトからメッセージ文字列を取得する。
   * @param error エラーオブジェクト
   * @returns エラーメッセージ文字列
   */
  private static toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Dedicated Worker (sqlite3EmbeddingWorkerPromiser) を取得または遅延初期化する。
   * @returns Promiser インスタンスとオープン済みインメモリ DB ID
   */
  private static async getOrInitPromiser() {
    if (SQLiteManager._promiserInstance && SQLiteManager._promiserDbId) {
      return { promiser: SQLiteManager._promiserInstance, dbId: SQLiteManager._promiserDbId };
    }
    if (!SQLiteManager._promiserPromise) {
      SQLiteManager._promiserPromise = (async () => {
        let promiserFn = sqlite3EmbeddingWorkerPromiser;
        if (typeof promiserFn !== 'function') {
          const mod = await import('@nojaja/sqlite-vec1-embeddinggemma2-wasm');
          promiserFn = (mod as unknown as { sqlite3EmbeddingWorkerPromiser?: typeof sqlite3EmbeddingWorkerPromiser }).sqlite3EmbeddingWorkerPromiser;
        }
        if (typeof promiserFn !== 'function') {
          throw new Error('sqlite3EmbeddingWorkerPromiser が利用できません');
        }
        const promiser = await promiserFn({
          embedding: {
            model: { network: 'allow' },
            defaultModel: 'ruri-v3',
            models: {
              'ruri-v3': {
                manifestUrl: '/manifests/ruri-v3.json'
              },
              'embeddinggemma-2': {
                dimension: 768,
                dtype: 'q4'
              }
            }
          }
        });
        const openRes = await promiser('open', { filename: ':memory:' });
        SQLiteManager._promiserInstance = promiser;
        SQLiteManager._promiserDbId = openRes.result.dbId;
      })();
    }
    await SQLiteManager._promiserPromise;
    return { promiser: SQLiteManager._promiserInstance!, dbId: SQLiteManager._promiserDbId! };
  }

  /**
   * 指定されたテキスト群のベクトルを Dedicated Worker で一括推論しキャッシュに格納する。
   * @param texts 推論対象テキスト配列
   * @param model モデル名（省略時は 'ruri-v3'）
   * @param onProgress 進捗コールバック (現在件数, 合計件数)
   */
  async fetchEmbeddings(texts: string[], model = 'ruri-v3', onProgress?: (current: number, total: number) => void) {
    const missing = texts.filter(
      (t) => typeof t === 'string' && t.trim().length > 0 && !this._embeddingCache.has(`${model}:${t}`) && !this._embeddingCache.has(t)
    );
    if (missing.length === 0) return;

    try {
      const { promiser, dbId } = await SQLiteManager.getOrInitPromiser();
      let count = 0;
      onProgress?.(0, missing.length);
      for (const text of missing) {
        const res = await promiser('exec', {
          dbId,
          sql: 'SELECT embedding(?, ?);',
          bind: [text, model]
        });
        const rawBlob = res.result?.resultRows?.[0]?.[0];
        if (rawBlob instanceof Uint8Array) {
          this._embeddingCache.set(`${model}:${text}`, rawBlob);
          this._embeddingCache.set(text, rawBlob);
        }
        count++;
        onProgress?.(count, missing.length);
      }
    } catch (err) {
      console.warn('Dedicated Worker 推論の実行に失敗しました:', err);
    }
  }

  /**
   * クエリ文字列からモデル名を検出する（例: VECTOR(512, 'ruri-v3') や embedding('...', 'model')）。
   * @param query SQL クエリ
   * @returns 検出されたモデル名（デフォルトは 'ruri-v3'）
   */
  private static detectModelFromQuery(query: string): string {
    const vectorDefMatch = /VECTOR\s*\(\s*\d+\s*,\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*\)/i.exec(query);
    if (vectorDefMatch) return vectorDefMatch[1];
    const funcModelMatch = /embedding(?:_query)?\s*\([^,)]+,\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/i.exec(query);
    if (funcModelMatch) return funcModelMatch[1];
    return 'ruri-v3';
  }

  /**
   * クエリ内のリテラル文字列 embedding('...') を抽出してモデルごとに分類する。
   * @param query SQL クエリ
   * @param defaultModel デフォルトモデル名
   * @returns モデルごとのテキスト配列マップ
   */
  private static extractLiteralEmbeddings(query: string, defaultModel: string): Map<string, string[]> {
    const literalRegex = /embedding\s*\(\s*'((?:''|[^'])*)'(?:\s*,\s*'([a-zA-Z0-9_-]+)')?\s*\)/gi;
    let match: RegExpExecArray | null;
    const literalMap = new Map<string, string[]>();
    while ((match = literalRegex.exec(query)) !== null) {
      const text = match[1].replace(/''/g, "'");
      const model = match[2] || defaultModel;
      if (!literalMap.has(model)) literalMap.set(model, []);
      literalMap.get(model)!.push(text);
    }
    return literalMap;
  }

  /**
   * 2つの float32 ベクトル間のコサイン距離 (1 - cosSim) を計算する。
   * @param a ベクトル A
   * @param b ベクトル B
   * @returns コサイン距離、または無効時 null
   */
  private static calculateCosineDistance(a: unknown, b: unknown): number | null {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return null;
    if (a.byteLength !== b.byteLength || a.byteLength === 0 || a.byteLength % 4 !== 0) return null;
    const len = a.byteLength / 4;
    const viewA = new DataView(a.buffer, a.byteOffset, a.byteLength);
    const viewB = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let dot = 0;
    let normASq = 0;
    let normBSq = 0;
    for (let i = 0; i < len; i++) {
      const valA = viewA.getFloat32(i * 4, true);
      const valB = viewB.getFloat32(i * 4, true);
      dot += valA * valB;
      normASq += valA * valA;
      normBSq += valB * valB;
    }
    if (normASq <= 0 || normBSq <= 0) return null;
    const cosSim = dot / (Math.sqrt(normASq) * Math.sqrt(normBSq));
    return 1 - Math.max(-1, Math.min(1, cosSim));
  }

  /**
   * メインスレッド SQLite インスタンスに embedding / DISTANCE UDF を登録する。
   */
  registerEmbeddingUdfs() {
    if (!this.db || typeof this.db.createFunction !== 'function') return;

    /**
     * キャッシュからテキストの埋め込みベクトルを取得する UDF 実装。
     * @param _ctx SQLite コンテキスト
     * @param args 引数配列 ([text, model?])
     * @returns ベクトル BLOB または null
     */
    const embeddingUdf = (_ctx: unknown, ...args: unknown[]) => {
      const text = args.length > 0 ? args[0] : null;
      if (typeof text !== 'string') return null;
      const model = args.length > 1 && typeof args[1] === 'string' ? args[1] : 'ruri-v3';
      return (
        this._embeddingCache.get(`${model}:${text}`) ||
        this._embeddingCache.get(`ruri-v3:${text}`) ||
        this._embeddingCache.get(`embeddinggemma-2:${text}`) ||
        this._embeddingCache.get(text) ||
        null
      );
    };

    try {
      const createFn = this.db.createFunction as unknown as (opt: {
        name: string;
        arity?: number;
        directOnly?: boolean;
        xFunc: (...args: unknown[]) => unknown;
      }) => void;

      for (const name of ['embedding', 'embedding_query']) {
        createFn.call(this.db, { name, arity: 1, xFunc: embeddingUdf });
        createFn.call(this.db, { name, arity: 2, xFunc: embeddingUdf });
      }

      createFn.call(this.db, {
        name: 'DISTANCE',
        arity: 2,
        xFunc: (_ctx: unknown, a: unknown, b: unknown) => SQLiteManager.calculateCosineDistance(a, b)
      });
    } catch (err) {
      console.warn('Embedding UDF 登録に失敗しました:', err);
    }
  }

  /**
   * カラム参照 embedding(カラム名) を含むクエリの推論処理を実行する。
   * @param query SQL クエリ
   * @param defaultModel デフォルトモデル名
   * @param onProgress 進捗コールバック
   */
  private async processColumnEmbeddings(query: string, defaultModel: string, onProgress?: (msg: string) => void) {
    const colMatch = /embedding\s*\(\s*([a-zA-Z0-9_".]+)(?:\s*,\s*'([a-zA-Z0-9_-]+)')?\s*\)/i.exec(query);
    const fromMatch = /FROM\s+([a-zA-Z0-9_".]+(?:\s*\.\s*[a-zA-Z0-9_".]+)?)/i.exec(query);
    if (!colMatch || !fromMatch || !this.db) return;

    const colExpr = colMatch[1].trim();
    const colModel = colMatch[2] || defaultModel;
    const fromExpr = fromMatch[1].replace(/;.*$/, '').trim();

    try {
      onProgress?.('推論対象テキストを抽出中...');
      const selectSql = `SELECT DISTINCT ${colExpr} AS _emb_col FROM ${fromExpr} WHERE ${colExpr} IS NOT NULL AND trim(cast(${colExpr} as text)) != ''`;
      const [res] = this.db.exec(selectSql);
      if (res && res.values) {
        const texts = res.values
          .map((row) => (row[0] !== null && row[0] !== undefined ? String(row[0]) : ''))
          .filter((t) => t.trim().length > 0);
        if (texts.length > 0) {
          onProgress?.(`ベクトル推論中 (${colModel}): 0/${texts.length} 件`);
          await this.fetchEmbeddings(texts, colModel, (curr, total) => {
            onProgress?.(`ベクトル推論中 (${colModel}): ${curr}/${total} 件`);
          });
        }
      }
    } catch (err) {
      console.warn('事前 embedding 抽出クエリの実行に失敗しました:', err);
    }
  }

  /**
   * クエリ実行前に embedding() 呼び出しを検知し、対象テキストの推論結果を事前生成してキャッシュする。
   * @param query SQL クエリ
   * @param onProgress 進捗メッセージコールバック
   */
  private async prepareEmbeddingForQuery(query: string, onProgress?: (msg: string) => void) {
    if (!query.toLowerCase().includes('embedding(')) return;

    this.registerEmbeddingUdfs();

    const detectedModel = SQLiteManager.detectModelFromQuery(query);
    const literalMap = SQLiteManager.extractLiteralEmbeddings(query, detectedModel);

    for (const [model, texts] of literalMap.entries()) {
      await this.fetchEmbeddings(texts, model, (curr, total) => {
        onProgress?.(`ベクトル推論中 (${model}): ${curr}/${total} 件`);
      });
    }

    await this.processColumnEmbeddings(query, detectedModel, onProgress);
  }

  /**
   * SQL クエリを実行して結果を返す。
   * @param query 実行する SQL クエリ文字列
   * @param bind バインドパラメータ（省略可）
   * @param onProgress 進捗メッセージコールバック（省略可）
   * @returns クエリ実行結果の配列
   */
  async executeQuery(query: string, bind?: unknown, onProgress?: (msg: string) => void) {
    const results: Record<string, unknown>[] = [];
    try {
      await this.prepareEmbeddingForQuery(query, onProgress);
      const statements = this.splitStatements(query);
      for (let i = 0; i < statements.length; i++) {
        const stmtSql = statements[i];
        if (statements.length > 1) {
          onProgress?.(`クエリ実行中 (${i + 1}/${statements.length})...`);
        } else {
          onProgress?.('クエリ実行中...');
        }
        try {
          const [result] = this.db.exec(stmtSql, bind);
          if (result && result.columns && result.columns.length > 0) {
            const resultMap = result.values.map((vals: unknown[]) => Object.fromEntries(result.columns.map((c: string, i: number) => [c, vals[i]])));
            results.push({ success: true, results: resultMap, columns: result.columns });
          } else {
            const changes = typeof this.db.changes === 'function' ? this.db.changes() : 0;
            results.push({ success: true, info: { changes } });
          }
        } catch (error: unknown) {
          results.push({ success: false, error: SQLiteManager.toErrorMessage(error) });
        }
      }
      return results;
    } catch (error: unknown) {
      results.push({ success: false, error: SQLiteManager.toErrorMessage(error) });
      return results;
    }
  }

  /**
   * エイリアス名バリデーション（SQL インジェクション対策）
   * @param alias 検証するエイリアス名
   * @returns void（不正な場合は例外をスロー）
   */
  static _validateAlias(alias: string) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) {
      throw new Error(`無効なエイリアス名です: "${alias}" (英数字・アンダースコアのみ、先頭は英字またはアンダースコア)`);
    }
  }

  /**
   * SQL 識別子をダブルクォートで安全に囲む
   * @param identifier 識別子
   * @returns エスケープ済み識別子
   */
  private static quoteIdentifier(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`;
  }

  /**
   * SQL 文字列リテラルをシングルクォートで安全に囲む
   * @param value 文字列値
   * @returns エスケープ済み SQL リテラル
   */
  private static quoteLiteral(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
  }

  /**
   * 追加 DB をアタッチする
   * @param {string} alias - スキーマ名（英数字・アンダースコアのみ）
   * @param {Uint8Array|null} data - DB バイナリデータ（null の場合は空 DB を作成）
   * @returns 登録されたエイリアス名
   */
  attachDatabase(alias: string, data: Uint8Array | null) {
    SQLiteManager._validateAlias(alias);
    const filename = `attached_${alias}_${((0xffffffff * Math.random()) >>> 0)}`;
    if (data && data.length) {
      this.createDbFile(filename, data);
    }
    this.original.db.exec.call(this.db, { sql: `ATTACH DATABASE '${filename}' AS "${alias}"` });
    this._attachedFiles[alias] = filename;
    return alias;
  }

  /**
   * アタッチ済み DB をデタッチする
   * @param alias デタッチするエイリアス名
   * @returns void
   */
  detachDatabase(alias: string) {
    SQLiteManager._validateAlias(alias);
    this.original.db.exec.call(this.db, { sql: `DETACH DATABASE "${alias}"` });
    delete this._attachedFiles[alias];
  }

  /**
   * PRAGMA database_list の結果を返す
   * @returns アタッチ済み DB 情報の配列
   */
  listAttachedDatabases() {
    const result = this.db.exec('PRAGMA database_list');
    if (!result || !result[0]) return [];
    return result[0].values.map((vals: unknown[]) => ({
      seq: vals[0],
      name: vals[1],
      file: vals[2]
    }));
  }

  /**
   * 指定したエイリアスのDBがアタッチされているか確認する
   * @param alias 確認するエイリアス名
   * @returns アタッチ済みの場合 true
   */
  hasAttachedDatabase(alias: string) {
    return this.listAttachedDatabases().some((dbInfo: Record<string, unknown>) => dbInfo.name === alias);
  }

  /**
   * アタッチ済み DB をバイナリとして出力する。
   * @param alias エクスポートするエイリアス名
   * @returns DB バイナリデータ
   */
  exportAttachedDatabase(alias: string) {
    SQLiteManager._validateAlias(alias);
    if (alias === 'main') return this.export();
    const filename = this._attachedFiles[alias];
    if (!filename) {
      throw new Error(`アタッチ済みDBが見つかりません: ${alias}`);
    }
    const attachedDb = new this.sqlite3.oo1.DB(filename, 'c');
    try {
      return this.sqlite3.capi.sqlite3_js_db_export(attachedDb);
    } finally {
      attachedDb.close();
    }
  }

  /**
   * 指定スキーマのオブジェクト一覧を取得する。
   * @param schemaName スキーマ名（デフォルト: main）
   * @returns スキーマ情報オブジェクト
   */
  getDatabaseSchema(schemaName = 'main') {
    const sql = `SELECT type, name FROM "${schemaName}".sqlite_master WHERE type IN ('table','view','index','trigger') ORDER BY type,name`;
    const schema: { alias: string; tables: string[]; views: string[]; indexes: string[]; triggers: string[]; tableColumns: Record<string, string[]> } = {
      alias: schemaName,
      tables: [],
      views: [],
      indexes: [],
      triggers: [],
      tableColumns: {}
    };
    try {
      const [rows] = this.db.exec(sql);
      if (!rows || !rows.values) return schema;
      rows.values.forEach((vals: unknown[]) => {
        const type = vals[0] as string;
        const name = vals[1] as string;
        if (type === 'table') schema.tables.push(name);
        if (type === 'view') schema.views.push(name);
        if (type === 'index') schema.indexes.push(name);
        if (type === 'trigger') schema.triggers.push(name);
      });

      schema.tables.forEach((tableName) => {
        schema.tableColumns[tableName] = this.getSchemaTableColumns(schemaName, tableName);
      });
    } catch {
      return schema;
    }
    return schema;
  }

  /**
   * 指定スキーマ配下のテーブルカラム一覧を取得する
   * @param schemaName スキーマ名
   * @param tableName テーブル名
   * @returns カラム名配列
   */
  private getSchemaTableColumns(schemaName: string, tableName: string): string[] {
    const schemaIdentifier = SQLiteManager.quoteIdentifier(schemaName);
    const tableLiteral = SQLiteManager.quoteLiteral(tableName);
    const sql = `SELECT name FROM ${schemaIdentifier}.pragma_table_info(${tableLiteral}) ORDER BY cid`;
    try {
      const [rows] = this.db.exec(sql);
      if (!rows?.values) return [];
      return rows.values
        .map((vals: unknown[]) => vals[0])
        .filter((name): name is string => typeof name === 'string');
    } catch {
      return [];
    }
  }

  /**
   * 全アタッチ DB（temp を除く）のスキーマ配列を返す
   * @returns スキーマ情報オブジェクトの配列
   */
  getAllDatabaseSchemas() {
    const dbs = this.listAttachedDatabases().filter((d: Record<string, unknown>) => d.name !== 'temp');
    return dbs.map((d: Record<string, unknown>) => this.getDatabaseSchema(d.name as string));
  }

  /**
   * 指定オブジェクトの DDL(SQL) を取得する
   * @param schemaName スキーマ名
   * @param objectType オブジェクト種別
   * @param objectName オブジェクト名
   * @returns CREATE 文の SQL 文字列
   */
  getSchemaObjectDdl(schemaName: string, objectType: 'table' | 'view' | 'index' | 'trigger', objectName: string): string {
    SQLiteManager._validateAlias(schemaName);
    const allowedTypes = ['table', 'view', 'index', 'trigger'];
    if (!allowedTypes.includes(objectType)) {
      throw new Error(`未対応のオブジェクト種別です: ${objectType}`);
    }

    const schemaIdentifier = SQLiteManager.quoteIdentifier(schemaName);
    const typeLiteral = SQLiteManager.quoteLiteral(objectType);
    const nameLiteral = SQLiteManager.quoteLiteral(objectName);
    const sql = `SELECT sql FROM ${schemaIdentifier}.sqlite_master WHERE type = ${typeLiteral} AND name = ${nameLiteral} LIMIT 1`;

    const [rows] = this.db.exec(sql);
    const ddl = rows?.values?.[0]?.[0];
    if (typeof ddl === 'string' && ddl.trim()) {
      return ddl;
    }
    throw new Error(`DDLが見つかりません: ${schemaName}.${objectName}`);
  }

  /**
   * 指定したテーブルの構造を取得する
   * @param tableName テーブル名
   * @returns テーブル構造の配列
   */
  getTableStructure(tableName: string) {
    const sql = `PRAGMA table_info(${tableName})`;
    const [rows] = this.db.exec(sql);
    return rows.values.map((vals: unknown[]) => Object.fromEntries(rows.columns.map((c: string, i: number) => [c, vals[i]])));
  }

  /**
   * 現在開いている main データベースをバイナリとして出力する。
   * @returns DB バイナリデータ
   */
  export() {
    return this.sqlite3.capi.sqlite3_js_db_export(this.db);
  }

  /**
   * 指定データでデータベースを再初期化する。
   * @param contents インポートする DB バイナリデータ
   * @returns 完了を示す Promise
   */
  async import(contents: Uint8Array) {
    this.db.close();
    await this.setupEnvironment(contents);
  }

  /**
   * 現在のデータベース接続を閉じる。
   */
  close() {
    this.db.close();
  }
}

export default SQLiteManager;
