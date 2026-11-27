import { test, expect } from '@playwright/test';
import { fillSqlEditor } from './helpers/monacoEditor';

test.describe('ruri-v3 (512次元) ETOM embedding クエリ実行の検証', () => {
  test('VECTOR(512, "ruri-v3") テーブルへの embedding(DESCRIPTION) INSERT が 512 次元 (2048 バイト) で成功すること', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WASM推論WorkerはChromium環境で動作検証');
    test.setTimeout(240000); // 初回モデルダウンロードを許容

    page.on('console', (msg) => {
      console.log(`[Browser Console ${msg.type()}]:`, msg.text());
    });
    page.on('pageerror', (err) => {
      console.log('[Browser PageError]:', err.message);
    });

    await page.goto('/');

    await page.waitForFunction(() => (window as any).__dbInitPromise !== undefined);
    const db = await page.evaluate(() => (window as any).__dbInitPromise);
    expect(db).toBeDefined();

    // 1. ソーステーブル作成
    await page.evaluate(async () => {
      const dbInst = await (window as any).__dbInitPromise;
      await dbInst.executeQuery(`
        CREATE TABLE IF NOT EXISTS dataset."Frameworx_DB_Model_21_0.ETOM_2" (
          ID INTEGER PRIMARY KEY,
          LEVEL integer,
          PARENT TEXT,
          NAME TEXT,
          TYPE TEXT,
          ORIGINAL_ID TEXT,
          DESCRIPTION TEXT,
          FUNCTION TEXT,
          BRIEF_DESCRIPTION TEXT,
          DOMAIN TEXT,
          CATEGORY TEXT,
          MATURITY_LEVEL TEXT,
          FRAMEWORX_STATUS TEXT
        );
        INSERT INTO dataset."Frameworx_DB_Model_21_0.ETOM_2" VALUES (
          1, 1, '0', 'Market Management', 'Core', '1.1',
          '市場の分析および顧客セグメントの管理を行う業務プロセス群',
          'Market Analysis', 'Market Management', 'Market/Sales', 'Strategy', '4', 'Production'
        );
      `);
    });

    // 2. ユーザーが提示した SQL をそのまま実行
    const userSql = `
      CREATE TABLE ETOM (
        ID PRIMARY KEY,
        LEVEL integer,
        PARENT,
        NAME,
        TYPE,
        ORIGINAL_ID,
        DESCRIPTION,
        FUNCTION,
        BRIEF_DESCRIPTION,
        DOMAIN,
        CATEGORY,
        MATURITY_LEVEL,
        FRAMEWORX_STATUS,
        EMBEDDING VECTOR (512, 'ruri-v3')
      );
      INSERT INTO ETOM (
        ID,LEVEL,PARENT,NAME,TYPE,ORIGINAL_ID,DESCRIPTION,FUNCTION,BRIEF_DESCRIPTION,DOMAIN,CATEGORY,MATURITY_LEVEL,FRAMEWORX_STATUS,EMBEDDING
      )
      SELECT 
        ID, LEVEL, PARENT, NAME, TYPE, ORIGINAL_ID, DESCRIPTION, FUNCTION, BRIEF_DESCRIPTION, DOMAIN, CATEGORY, MATURITY_LEVEL, FRAMEWORX_STATUS,embedding(DESCRIPTION)
      FROM 
        dataset."Frameworx_DB_Model_21_0.ETOM_2" ;
    `;
    await fillSqlEditor(page, userSql);
    await page.waitForTimeout(500);
    await page.click('#run-button');

    // 実行成功メッセージを確認
    await expect(page.locator('.status-success')).toContainText('クエリ2を実行しました: 1 行に影響', { timeout: 180000 });

    // 3. ベクトルのバイト長が 512 次元 (2048 バイト) であることを検証
    await fillSqlEditor(page, 'SELECT typeof(EMBEDDING) AS t, length(EMBEDDING) AS l FROM ETOM WHERE ID = 1;');
    await page.waitForTimeout(500);
    await page.click('#run-button');

    await expect(page.locator('#results-grid')).toContainText('blob');
    await expect(page.locator('#results-grid')).toContainText('2048');

    // 4. OPFS 内のファイル一覧を確認し、ruri-v3 のキャッシュが存在することを検証
    const opfsFiles = await page.evaluate(async () => {
      async function getFiles(dirHandle: any, path = ''): Promise<string[]> {
        const files: string[] = [];
        for await (const [name, handle] of dirHandle.entries()) {
          const currentPath = path ? `${path}/${name}` : name;
          if (handle.kind === 'file') {
            files.push(currentPath);
          } else if (handle.kind === 'directory') {
            const sub = await getFiles(handle, currentPath);
            files.push(...sub);
          }
        }
        return files;
      }
      const root = await navigator.storage.getDirectory();
      return await getFiles(root);
    });
    console.log('OPFS FILES AFTER RURI-V3 INFERENCE:', JSON.stringify(opfsFiles, null, 2));

    const hasRuriModel = opfsFiles.some((f) => f.includes('ruri-v3') || f.includes('2c4a62fabf46ce105c2c82b60e04eb47702b327a568f1b8de74094a03ea59b5b'));
    expect(hasRuriModel).toBe(true);
  });
});
