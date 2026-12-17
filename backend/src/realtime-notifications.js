const { realtimeDatabase } = require('./realtime-database');
const { HttpError } = require('./http');
const { isClassroom } = require('./classrooms');

const records = snapshot => Object.values(snapshot.val() || {});

function allocateId(data, collection) {
  data._sequences ||= {};
  const last = Object.keys(data[collection] || {})
    .reduce((max, key) => Math.max(max, Number(key) || 0), Number(data._sequences[collection]) || 0);
  data._sequences[collection] = last + 1;
  return last + 1;
}

function createRealtimeNotifications(database = realtimeDatabase()) {
  async function mutate(change) {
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

  return {
    async listAlerts({ userId, roomId, archived, limit }) {
      const all = database.ref('alerts');
      const query = roomId == null ? all : all.orderByChild('room_id').equalTo(roomId);
      const [alerts, archives, rooms] = await Promise.all([
        query.get(),
        database.ref('alert_archives').orderByChild('user_id').equalTo(userId).get(),
        database.ref('rooms').get()
      ]);
      const bookmarked = new Map(records(archives).map(row => [row.alert_id, row.archived_at]));
      const roomData = rooms.val() || {};
      return records(alerts).filter(row => bookmarked.has(row.id) === archived)
        .sort((a, b) => b.id - a.id).slice(0, limit)
        .map(row => ({ ...row, room_id: row.room_id ?? null,
          metric: row.metric ?? null, reading_value: row.reading_value == null ? null : Number(row.reading_value),
          room_no: roomData[row.room_id]?.room_no, ts: Date.parse(row.created_at),
          archived_at: bookmarked.get(row.id) }));
    },

    async temperatureAlerts(days, now = Date.now()) {
      const [rooms, alerts] = await Promise.all([
        database.ref('rooms').get(),
        database.ref('alerts').orderByChild('metric').equalTo('temp').get()
      ]);
      const byRoom = new Map(records(rooms)
        .filter(room => isClassroom(room.floor_no, room.room_no))
        .map(room => [room.id, { room, count: 0, dates: new Set(), latest: null }]));
      for (const alert of records(alerts)) {
        const summary = byRoom.get(alert.room_id);
        const time = Date.parse(alert.created_at);
        if (!summary || alert.type !== 'exceeded' || !Number.isFinite(time) ||
            (days != null && time < now - days * 86400000)) continue;
        summary.count++;
        summary.dates.add(new Date(time).toISOString().slice(0, 10));
        summary.latest = Math.max(summary.latest ?? time, time);
      }
      return [...byRoom.values()].map(({ room, count, dates, latest }) => ({
        id: room.id, room_no: room.room_no, floor_no: room.floor_no,
        alert_count: count, alert_days: dates.size, last_alert_at: latest
      })).sort((a, b) => b.alert_count - a.alert_count ||
        (b.last_alert_at ?? 0) - (a.last_alert_at ?? 0) || a.room_no - b.room_no);
    },

    archiveAlerts(userId, ids, archived) {
      const archivedAt = new Date().toISOString();
      return mutate(data => {
        if (ids.some(id => !data.alerts?.[id])) throw new HttpError(404, 'One or more alerts no longer exist.');
        data.alert_archives ||= {};
        for (const id of ids) {
          const key = `${userId}_${id}`;
          if (archived) data.alert_archives[key] ||= { user_id: userId, alert_id: id, archived_at: archivedAt };
          else delete data.alert_archives[key];
        }
        return true;
      });
    },

    addAlert(alert) {
      const createdAt = new Date().toISOString();
      return mutate(data => {
        if (alert.room_id != null && !data.rooms?.[alert.room_id]) throw new HttpError(404, 'Room not found.');
        const id = allocateId(data, 'alerts');
        data.alerts ||= {};
        data.alerts[id] = { ...alert, id, created_at: createdAt };
        return id;
      });
    },

    async listRecipients() {
      const snapshot = await database.ref('sms_recipients').get();
      return records(snapshot).sort((a, b) => a.id - b.id);
    },

    saveRecipient(id, edits) {
      const createdAt = new Date().toISOString();
      return mutate(data => {
        data.sms_recipients ||= {};
        const current = id == null ? null : data.sms_recipients[id];
        if (id != null && !current) throw new HttpError(404, 'Recipient not found.');
        if (edits.phone && Object.values(data.sms_recipients).some(row => row.id !== id && row.phone === edits.phone)) {
          throw new HttpError(409, 'That number is already in the list.');
        }
        const recipient = current
          ? { ...current, ...edits }
          : { ...edits, id: allocateId(data, 'sms_recipients'), sms_enabled: 1, created_at: createdAt };
        data.sms_recipients[recipient.id] = recipient;
        return recipient;
      });
    },

    removeRecipient(id) {
      return mutate(data => {
        if (!data.sms_recipients?.[id]) throw new HttpError(404, 'Recipient not found.');
        data._sequences ||= {};
        data._sequences.sms_recipients = Math.max(Number(data._sequences.sms_recipients) || 0, id);
        delete data.sms_recipients[id];
        return true;
      });
    }
  };
}

module.exports = { createRealtimeNotifications };
