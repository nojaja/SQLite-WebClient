import init from '@nojaja/sqlite-vec1-embeddinggemma2-wasm';
import SQLiteManager from '../../src/js/SQLiteManager';

describe('SQLiteManager - DISTANCE function', () => {
  let manager: SQLiteManager;

  beforeAll(async () => {
    const sqlite3 = await (init as unknown as () => Promise<any>)();
    manager = new SQLiteManager(sqlite3);
    await manager.setupEnvironment(null);
  });

  afterAll(() => {
    manager?.close();
  });

  it('DISTANCE UDF should calculate cosine distance using library native implementation', () => {
    const vecA = new Uint8Array(new Float32Array([1, 0, 0]).buffer);
    const vecB = new Uint8Array(new Float32Array([0, 1, 0]).buffer);

    // 直交ベクトル: distance = 1.0
    const [resultOrthogonal] = manager.db!.exec({
      sql: 'SELECT DISTANCE(?, ?) as d',
      bind: [vecA, vecB],
    });
    expect(resultOrthogonal.columns).toEqual(['d']);
    expect(resultOrthogonal.values[0][0]).toBeCloseTo(1.0, 5);

    // 同一ベクトル: distance = 0.0
    const [resultIdentical] = manager.db!.exec({
      sql: 'SELECT DISTANCE(?, ?) as d',
      bind: [vecA, vecA],
    });
    expect(resultIdentical.columns).toEqual(['d']);
    expect(resultIdentical.values[0][0]).toBeCloseTo(0.0, 5);
  });

  it('registerEmbeddingUdfs should keep DISTANCE working without local overwrite', () => {
    manager.registerEmbeddingUdfs();

    const vecA = new Uint8Array(new Float32Array([1, 2, 3]).buffer);
    const [res] = manager.db!.exec({
      sql: 'SELECT DISTANCE(?, ?) as d',
      bind: [vecA, vecA],
    });
    expect(res.values[0][0]).toBeCloseTo(0.0, 5);
  });

  it('SQLiteManager should not define calculateCosineDistance method', () => {
    expect((SQLiteManager as any).calculateCosineDistance).toBeUndefined();
  });
});
