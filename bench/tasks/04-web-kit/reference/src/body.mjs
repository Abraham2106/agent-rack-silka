import { parseQuery } from './query.mjs';
const fail = (status, m) => Object.assign(Error(m), { status });
export function readBody(request, { limit = 100000 } = {}) {
  return new Promise((resolve, reject) => {
    if (Number(request.headers['content-length']) > limit) { request.resume(); reject(fail(413, 'Too large')); return; }
    let parts = [], size = 0, done = false; const bad = e => { if (done) return; done = true; parts = []; request.resume(); reject(e); };
    request.on('data', c => { if (done) return; size += c.length; if (size > limit) bad(fail(413, 'Too large')); else parts.push(c); });
    request.on('aborted', () => bad(fail(400, 'The request was cut'))); request.on('error', () => bad(fail(400, 'The request was cut'))); request.on('close', () => { if (!request.complete) bad(fail(400, 'The request was cut')); });
    request.on('end', () => {
      if (done) return; if (!request.complete) { bad(fail(400, 'The request was cut')); return; } const data = Buffer.concat(parts), type = (request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(); if (!data.length) { done = true; resolve(undefined); return; }
      try { const text = () => new TextDecoder('utf-8', { fatal: true }).decode(data); const v = type === 'application/json' ? JSON.parse(text()) : type === 'application/x-www-form-urlencoded' ? parseQuery(text()) : type.startsWith('text/') ? text() : data; done = true; resolve(v); } catch { bad(fail(400, 'Not valid')); }
    });
  });
}
