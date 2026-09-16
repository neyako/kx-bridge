// Run with playwright-cli eval after opening the mock dashboard.
async () => {
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  window.__kxXss = 0;
  const hostile = `part'\\<img src=x onerror="window.__kxXss=1">.gcode`;
  const oldPrint = storePrint;
  const oldThumbs = _loadVisiblePrinterThumbnails;
  const oldFiles = storeFiles;
  const oldPrinterFiles = printerFiles;
  let selected;
  try {
    storePrint = (id, filename) => { selected = filename; };
    storeFiles = [{id:'smoke',filename:hostile,size_bytes:20}];
    renderStore();
    const store = document.getElementById('store-grid');
    check(!store.querySelector('img'), 'Filename became markup');
    check(store.querySelector('[title]').title === hostile, 'Filename was changed');
    store.querySelector('button').click();
    check(selected === hostile, 'Inline print handler corrupted the filename');
    _loadVisiblePrinterThumbnails = () => {};
    printerFiles = [{filename:hostile,size:20}];
    renderPrinterFiles();
    check(!document.getElementById('printer-store-grid').querySelector('img'), 'Printer filename became markup');
    const box = document.createElement('div');
    _setObjectSvg(box, '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__kxXss=1"><script>window.__kxXss=1</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject><image href="https://unrelated.invalid/x"/><g id="part"><path d="M0 0 L10 10" fill="url(https://unrelated.invalid/x)" onclick="window.__kxXss=1"/></g></svg>');
    check(box.querySelector('g#part path'), 'SVG geometry was lost');
    check(!box.querySelector('script,foreignObject,image,[onload],[onclick],[href]'), 'Active SVG survived');
    check(!box.querySelector('path').hasAttribute('fill'), 'External paint URL survived');
    document.body.append(box);
    await new Promise(resolve => setTimeout(resolve, 50));
    box.remove();
    check(window.__kxXss === 0, 'Injected script ran');
    return 'Filename, inline handler and SVG checks passed';
  } finally {
    storePrint = oldPrint;
    _loadVisiblePrinterThumbnails = oldThumbs;
    storeFiles = oldFiles;
    printerFiles = oldPrinterFiles;
    renderStore();
    renderPrinterFiles();
  }
}
