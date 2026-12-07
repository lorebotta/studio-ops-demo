function createWriteTransaction({ getClient, ensureDb }) {
  let chain = Promise.resolve();
  return async (work, { bootstrapping = false } = {}) => {
    if (!bootstrapping) await ensureDb();
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        let tx;
        try {
          tx = await getClient().transaction("write");
          const result = await work(tx);
          await tx.commit();
          return result;
        } catch (error) {
          if (tx && !tx.closed) await tx.rollback().catch(() => {});
          if (attempt >= 5 || !/SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(String(error))) throw error;
          await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        } finally {
          if (tx && !tx.closed) tx.close();
        }
      }
    };
    const pending = chain.then(run, run);
    chain = pending.catch(() => {});
    return pending;
  };
}

module.exports = { createWriteTransaction };
