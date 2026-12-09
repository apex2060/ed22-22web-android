'use strict';
/* Title of the Parent area card: "Parent area: <child name>" when a child is chosen, else plain "Parent area". */
(function (root) {
  function parentTitle(name) {
    const n = String(name == null ? '' : name).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    return n ? `Parent area: ${n}` : 'Parent area';
  }
  root.parentTitle = parentTitle;
  if (typeof module !== 'undefined' && module.exports) module.exports = { parentTitle };
})(typeof window !== 'undefined' ? window : globalThis);
