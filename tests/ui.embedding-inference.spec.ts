import { test, expect } from '@playwright/test';
import { fillSqlEditor } from './helpers/monacoEditor';

declare global {
  interface Window {
    __dbInitPromise?: Promise<unknown>;
  }
}

test.describe('embedding UDF 呼び出し時の挙動検証 (TDD)', () => {
  test('メインスレッド環境で embedding() を含むクエリが Dedicated Worker と連携して正常に実行できること', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WASM推論WorkerはChromium環境で動作検証');
    test.setTimeout(180000);
    await page.goto('/');

    await page.waitForFunction(() => (window as any).__dbInitPromise !== undefined);
    await page.evaluate(() => (window as any).__dbInitPromise);

    // embedding() 関数を含むクエリを実行
    const testSql = `
      CREATE TABLE test_vec (id INT, text TEXT, emb BLOB);
      INSERT INTO test_vec VALUES (1, 'hello', embedding('hello'));
    `;
    await fillSqlEditor(page, testSql);
    await page.waitForTimeout(1000);
    await page.click('#run-button');

    // クエリが正常に成功すること
    await expect(page.locator('.status-success')).toContainText('クエリ2を実行しました', { timeout: 120000 });
  });

  test('0.0.1-build2 の sqlite3EmbeddingWorkerPromiser を用いて Dedicated Worker 経由で embedding() が実行可能であること', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WASMスレッドおよびONNX推論WorkerはChromium環境で動作検証');
    test.setTimeout(180000); // 初回モデルダウンロード（約300MB）を許容

    page.on('console', (msg) => {
      console.log(`[Browser Console ${msg.type()}]:`, msg.text());
    });
    page.on('pageerror', (err) => {
      console.log('[Browser PageError]:', err.message);
    });

    await page.goto('/');

    const workerResult = await page.evaluate(async () => {
      try {
        const importUrl = '/node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/index-browser.mjs';
        const module = await (new Function('url', 'return import(url)')(importUrl) as Promise<{
          sqlite3EmbeddingWorkerPromiser?: (config?: Record<string, unknown>) => Promise<
            (type: string, args?: Record<string, unknown>) => Promise<{ result: { dbId?: string; resultRows?: unknown[][] } }>
          >;
        }>);
        if (typeof module.sqlite3EmbeddingWorkerPromiser !== 'function') {
          return { supported: false, error: 'sqlite3EmbeddingWorkerPromiser not found', keys: Object.keys(module) };
        }

        const promiser = await module.sqlite3EmbeddingWorkerPromiser({
          embedding: { model: { network: 'allow' } }
        });

        // インメモリ DB をオープン
        const openRes = await promiser('open', { filename: ':memory:' });
        const dbId = openRes.result.dbId;

        // embedding() 関数を呼び出すクエリを実行
        const execRes = await promiser('exec', {
          dbId,
          sql: "SELECT typeof(embedding('hello')) AS emb_type, length(embedding('hello')) AS emb_len;"
        });

        await promiser('close', { dbId });
        await promiser('shutdown', {});

        return {
          supported: true,
          success: true,
          resultRows: execRes.result.resultRows
        };
      } catch (err: unknown) {
        return {
          supported: true,
          success: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    });

    console.log('workerResult:', JSON.stringify(workerResult));
    expect(workerResult.supported).toBe(true);
    if (!workerResult.success) {
      console.log('Worker inference result error:', workerResult.error);
    }
    // Worker 経由で推論が正常に実行され、768次元のFloat32ベクトル(3072バイトのBlob)が得られること
    expect(workerResult.success).toBe(true);
    expect(workerResult.resultRows).toBeDefined();
    // resultRows: [["blob", 3072]]
    expect(workerResult.resultRows?.[0]?.[0]).toBe('blob');
    expect(workerResult.resultRows?.[0]?.[1]).toBe(3072);
  });
});
