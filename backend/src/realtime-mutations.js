const { HttpError } = require('./http');

function preserveId(data, collection, id) {
  data._sequences ||= {};
  data._sequences[collection] = Math.max(Number(data._sequences[collection]) || 0, id);
}

function allocateId(data, collection) {
  const last = Object.keys(data[collection] || {})
    .reduce((max, key) => Math.max(max, Number(key) || 0), Number(data._sequences?.[collection]) || 0);
  preserveId(data, collection, last + 1);
  return last + 1;
}

async function mutateRealtime(database, change) {
  let outcome;
  let failure;
  const result = await database.ref().transaction(data => {
    failure = undefined;
    outcome = undefined;
    // Firebase may invoke a transaction with a cold local cache before checking the server.
    if (!data) return data;
    try {
      outcome = change(data);
      return data;
    } catch (error) {
      failure = error;
      return undefined;
    }
  }, undefined, false);
  if (failure) throw failure;
  if (!result.committed || outcome === undefined) throw new HttpError(503, 'Firebase could not save the change.');
  return outcome;
}

module.exports = { allocateId, preserveId, mutateRealtime };
