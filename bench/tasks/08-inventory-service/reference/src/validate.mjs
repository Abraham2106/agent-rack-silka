export function check(schema, value) {
  const out = []; walk(schema, value, ''); return out;
  function walk(s, v, path) {
    const say = message => { out.push({ path, message }); };
    switch (s.type) {
      case 'string': if (typeof v !== 'string') say('must be a string'); else if (v.length < (s.min ?? 0)) say('too short'); else if (v.length > (s.max ?? Infinity)) say('too long'); else if (s.pattern !== undefined && !new RegExp(s.pattern).test(v)) say('has a wrong format'); return;
      case 'integer': if (!Number.isInteger(v)) say('must be an integer'); else if (v < (s.min ?? -Infinity)) say('too small'); else if (v > (s.max ?? Infinity)) say('too large'); return;
      case 'boolean': if (typeof v !== 'boolean') say('must be a boolean'); return; case 'one': if (!s.values.includes(v)) say('must be one of ' + s.values.join(', ')); return;
      case 'list': if (!Array.isArray(v)) say('must be a list'); else if (v.length < (s.min ?? 0)) say('too short'); else if (v.length > (s.max ?? Infinity)) say('too long'); else v.forEach((x, i) => walk(s.of, x, `${path}[${i}]`)); return;
      case 'object': { if (!v || typeof v !== 'object' || Array.isArray(v)) { say('must be an object'); return; } const at = k => path ? path + '.' + k : k; for (const [k, f] of Object.entries(s.fields)) if (Object.hasOwn(v, k) && v[k] !== undefined) walk(f, v[k], at(k)); else if (!s.optional?.includes(k)) out.push({ path: at(k), message: 'required' }); for (const k of Object.keys(v)) if (!Object.hasOwn(s.fields, k)) out.push({ path: at(k), message: 'unknown field' }); }
    }
  }
}
