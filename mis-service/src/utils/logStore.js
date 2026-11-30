// In-memory log store per configId
// Keeps last 500 lines; accessible from route and compute utility

const store = new Map(); // configId (int) -> [{ts, msg}]

function pushLog(configId, msg) {
  const id = Number(configId);
  if (!store.has(id)) store.set(id, []);
  const logs = store.get(id);
  logs.push({ ts: new Date().toISOString(), msg });
  if (logs.length > 500) logs.shift();
  console.log(`[Config ${id}] ${msg}`);
}

function getLogs(configId) {
  return store.get(Number(configId)) || [];
}

function clearLogs(configId) {
  store.set(Number(configId), []);
}

module.exports = { pushLog, getLogs, clearLogs };
