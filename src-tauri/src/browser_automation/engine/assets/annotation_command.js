// One typed command for the overlay mounted in this isolated world.
var api = window.__TROUPE_ANNOTATE__;
if (!api || typeof api.dispatch !== 'function' || !p.command) return false;
api.dispatch(p.command);
return true;
