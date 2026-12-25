// Makes elements without writing HTML: what comes from agents always goes in as text.
function make(el, props, children) {
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'css') Object.assign(el.style, value);
    else if (key === 'data') Object.assign(el.dataset, value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(3).filter(c => c !== null && c !== undefined && c !== false));
  return el;
}
/** h('button.plain', { onclick }, children…); s() does the same with SVG. */
export const h = (tag, props, ...children) => { const [name, ...classes] = tag.split('.'); const el = document.createElement(name); if (classes.length) el.className = classes.join(' '); return make(el, props, children); };
export const s = (tag, props, ...children) => { const [name, ...classes] = tag.split('.'); const el = document.createElementNS('http://www.w3.org/2000/svg', name); if (classes.length) el.setAttribute('class', classes.join(' ')); return make(el, props, children); };
