(function (root) {
  'use strict';
  const PublicRecords = typeof module !== 'undefined' ? require('./public-records.js') : root.PublicRecords;
  const SCHEMA_VERSION = 'btc-public-records/v1';
  const LOG_HINT = 'original repository/runtime/records.jsonl';
  const COVERAGE = {
    companion_recorded_log:'Available companion repository log; may span restarts, with unrecorded periods excluded',
    last_20_snapshots:'Fallback: last 20 retained snapshots only; not a full session',
  };

  function bundle(values, coverage, generatedAt, options = {}) {
    if (!Object.hasOwn(COVERAGE, coverage) || !Array.isArray(values)) throw Error('invalid export');
    const fallback = coverage === 'last_20_snapshots';
    const candidates = fallback ? values.slice(-20) : values;
    const records = [];
    let skipped = Number.isSafeInteger(options.skippedRecordCount) && options.skippedRecordCount >= 0
      ? options.skippedRecordCount : 0;
    for (const value of candidates) {
      try { records.push(PublicRecords.sanitize(value)); }
      catch { skipped++; }
    }
    const observations = records.filter(record => record.type === 'observation');
    const times = records.map(record => record.at).sort();
    const observationTimes = observations.map(record => record.observation.observedAt).sort();
    return {
      schemaVersion:SCHEMA_VERSION,
      metadata:{
        generatedAt:PublicRecords.timestamp(generatedAt),
        coverage,
        coverageLabel:COVERAGE[coverage],
        recordCount:records.length,
        observationCount:observations.length,
        spotRecordCount:records.filter(record => record.type === 'spot').length,
        skippedRecordCount:skipped,
        droppedRecordCount:fallback ? Math.max(0, values.length - 20) : 0,
        partialRecordSet:fallback || skipped > 0,
        fullExperimentCoverage:false,
        snapshotLimit:fallback ? 20 : null,
        firstRecordAt:times[0] || null,
        lastRecordAt:times.at(-1) || null,
        firstObservationAt:observationTimes[0] || null,
        lastObservationAt:observationTimes.at(-1) || null,
        logDestination:typeof options.logDestination === 'string'
          && /[\\/]runtime[\\/]records\.jsonl$/.test(options.logDestination)
          && options.logDestination.length < 1024 && !/[\r\n\0]/.test(options.logDestination)
          ? options.logDestination : null,
        logDestinationHint:LOG_HINT,
        logDestinationStatus:fallback ? 'expected_unverified' : 'configured',
        providerState:'runtime_state_not_exported',
        predictionsIncluded:records.some(record => record.type === 'forecast'),
      },
      records,
    };
  }

  function fallback(history, observation, generatedAt) {
    const observations = Array.isArray(history) && history.length ? history : observation ? [observation] : [];
    return bundle(observations.map(value => ({type:'observation', at:value?.observedAt, observation:value})),
      'last_20_snapshots', generatedAt);
  }

  function jsonl(value) {
    return [JSON.stringify({type:'export_metadata', schemaVersion:SCHEMA_VERSION, ...value.metadata}),
      ...value.records.map(record => JSON.stringify(record))].join('\n') + '\n';
  }

  function csvCell(value) {
    let text = value == null ? '' : String(value);
    if (/^[\s]*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  const COLUMNS = [
    'schema_version', 'export_generated_at', 'coverage', 'record_count', 'observation_count',
    'skipped_record_count', 'dropped_record_count', 'partial_record_set',
    'first_record_at', 'last_record_at', 'log_destination',
    'log_destination_status', 'snapshot_limit', 'provider_state', 'predictions_included',
    'record_type', 'record_at', 'event_url', 'window_start', 'window_end',
    'threshold', 'threshold_provenance', 'selected_side', 'bid_cents', 'ask_cents',
    'pairs_json', 'spot_price', 'spot_observed_at', 'terms_source', 'terms_condition',
    'terms_averaging', 'cutoff_label', 'round_key', 'unknown_gaps_json',
    'reference', 'action', 'method', 'outcome', 'evidence',
    'evidence_received_at', 'forecast_probability_yes', 'action_confidence', 'strength',
    'forecast_kind', 'input_as_of', 'input_hash', 'forecast_expires_at', 'resolved_model', 'reported_model_cost',
  ];

  function csv(value) {
    const m = value.metadata;
    const rows = value.records.length ? value.records : [{type:'export_metadata'}];
    const lines = rows.map(record => {
      const f = record.forecast;
      const o = record.observation || f?.inputObservation;
      const selected = o?.pairs?.length === 1 ? o.pairs[0] : null;
      const spot = record.spot || o?.spotContext;
      const fields = [
        SCHEMA_VERSION, m.generatedAt, m.coverage, m.recordCount, m.observationCount,
        m.skippedRecordCount, m.droppedRecordCount, m.partialRecordSet,
        m.firstRecordAt, m.lastRecordAt, m.logDestination,
        m.logDestinationStatus, m.snapshotLimit, m.providerState, m.predictionsIncluded,
        record.type, record.at, o?.sourceUrl, o?.window?.start, o?.window?.end,
        o?.threshold, o?.thresholdProvenance, selected?.side, selected?.bid, selected?.ask,
        o ? JSON.stringify(o.pairs) : null, spot?.price, spot?.observedAt,
        o?.terms?.source, o?.terms?.condition, o?.terms?.averaging, o?.terms?.cutoff,
        o?.roundKey, o ? JSON.stringify(o.unknownGaps) : null,
        record.reference, record.action || f?.recommendation?.action, record.method || f?.method, record.outcome, record.evidence,
        record.evidenceReceivedAt, f?.probabilityYes, f?.actionConfidence, f?.strength,
        f?.kind, f?.inputAsOf, f?.inputHash, f?.expiresAt, f?.model, f?.reportedCost,
      ];
      return fields.map(csvCell).join(',');
    });
    return [COLUMNS.map(csvCell).join(','), ...lines].join('\r\n') + '\r\n';
  }

  async function loadExport(fetchImpl, storage, now) {
    try {
      const response = await fetchImpl('http://127.0.0.1:8765/export', {
        cache:'no-store', signal:AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('unavailable');
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 12 * 1024 * 1024) { await reader.cancel(); throw Error('too large'); }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const raw = JSON.parse(new TextDecoder().decode(bytes));
      if (raw.schemaVersion !== SCHEMA_VERSION || raw.metadata?.coverage !== 'companion_recorded_log') {
        throw Error('invalid coverage');
      }
      return bundle(raw.records, 'companion_recorded_log', raw.metadata.generatedAt, {
        skippedRecordCount:raw.metadata.skippedRecordCount,
        logDestination:raw.metadata.logDestination,
      });
    } catch {
      const state = await storage.get(['history', 'observation']);
      return fallback(state.history, state.observation, new Date(now()).toISOString());
    }
  }

  const api = {SCHEMA_VERSION, LOG_HINT, bundle, fallback, jsonl, csv, csvCell, COLUMNS, loadExport};
  if (typeof module !== 'undefined') module.exports = api;
  root.ExportData = api;
})(globalThis);
