import { test, expect } from '@playwright/test';
import { fillSqlEditor } from './helpers/monacoEditor';

declare global {
  interface Window {
    __dbInitPromise?: Promise<unknown>;
  }
}

test.describe('ETOM embedding クエリ実行の検証 (TDD)', () => {
  test('dataset からの SELECT ... embedding(DESCRIPTION) を含む INSERT クエリが正常に実行できること', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WASM推論WorkerはChromium環境で動作検証');
    test.setTimeout(180000); // 初回モデルダウンロード（約300MB）を許容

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

    // 1. 既存の dataset スキーマにソーステーブルを作成してデータを投入
    await page.evaluate(async () => {
      const dbInst = await (window as any).__dbInitPromise;
      dbInst.executeQuery(`
        CREATE TABLE IF NOT EXISTS dataset.ETOM_SOURCE (
          ID INTEGER PRIMARY KEY,
          NAME TEXT,
          DESCRIPTION TEXT
        );
        INSERT INTO dataset.ETOM_SOURCE VALUES (1, 'Customer Care', '顧客対応およびサポートを行う機能');
      `);
    });

    // 2. ユーザーが実行したいクエリ（テーブル作成と embedding(DESCRIPTION) 付き INSERT）
    const sql = `
      CREATE TABLE ETOM (
        ID INTEGER PRIMARY KEY,
        NAME TEXT,
        DESCRIPTION TEXT,
        EMBEDDING VECTOR (768, 'embeddinggemma-2')
      );
      INSERT INTO ETOM (ID, NAME, DESCRIPTION, EMBEDDING)
      SELECT ID, NAME, DESCRIPTION, embedding(DESCRIPTION)
      FROM dataset.ETOM_SOURCE;
    `;
    await fillSqlEditor(page, sql);
    await page.waitForTimeout(1000);
    await page.click('#run-button');

    // 実行成功メッセージを確認（変更行数が正しく 1 行に影響 と表示されること）
    await expect(page.locator('.status-success')).toContainText('クエリ2を実行しました: 1 行に影響', { timeout: 120000 });

    // 3. ベクトルが正常に格納されたか検証
    await fillSqlEditor(page, 'SELECT typeof(EMBEDDING) AS t, length(EMBEDDING) AS l FROM ETOM WHERE ID = 1;');
    await page.waitForTimeout(500);
    await page.click('#run-button');

    await expect(page.locator('#results-grid')).toContainText('blob');
    await expect(page.locator('#results-grid')).toContainText('3072');
  });
});
