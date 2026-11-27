import { test, expect } from '@playwright/test';
import { fillSqlEditor } from './helpers/monacoEditor';

test.describe('サイトオープンとDB初期化の検証 (TDD)', () => {
  test('サイトオープン時に未処理例外 (Vue warn, VectorError: E_INFERENCE) が発生しないこと', async ({ page }) => {
    const pageErrors: Error[] = [];
    const consoleErrors: string[] = [];

    page.on('pageerror', (err) => {
      pageErrors.push(err);
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto('/');

    // DB 初期化完了を待機
    await page.waitForFunction(() => {
      return (window as any).__dbInitPromise !== undefined;
    });

    // __dbInitPromise が reject されずに resolve することを確認
    const dbResolved = await page.evaluate(async () => {
      try {
        const db = await (window as any).__dbInitPromise;
        return { success: true, hasDb: Boolean(db) };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: message };
      }
    });

    expect(dbResolved.success).toBe(true);
    expect(dbResolved.hasDb).toBe(true);

    // 未処理の例外・Vue エラーが発生していないこと
    expect(pageErrors).toHaveLength(0);
    const criticalErrors = consoleErrors.filter(
      (err) => err.includes('Unhandled error') || err.includes('E_INFERENCE') || err.includes('VectorError')
    );
    expect(criticalErrors).toHaveLength(0);
  });

  test('サイトオープン後に基本クエリが正常に実行できること', async ({ page }) => {
    await page.goto('/');

    await page.waitForFunction(() => (window as any).__dbInitPromise !== undefined);
    await page.evaluate(() => (window as any).__dbInitPromise);

    // SQL エディタにテーブル作成とデータ投入クエリを入力
    const testSql = `
      CREATE TABLE init_test (id INT, name TEXT);
      INSERT INTO init_test VALUES (1, 'ready');
    `;
    await fillSqlEditor(page, testSql);
    await page.waitForTimeout(1000);
    await page.click('#run-button');

    // 実行成功メッセージを確認
    await expect(page.locator('.status-success')).toContainText('クエリ2を実行しました', { timeout: 10000 });
  });
});
