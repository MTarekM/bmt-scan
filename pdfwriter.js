// Minimal PDF writer: one JPEG per page, fitted to A4 width. Works offline, no library.
// makePdf([{bytes: Uint8Array (JPEG), width, height}]) -> Blob
(function (global) {
  function makePdf(images) {
    const enc = new TextEncoder();
    const parts = [];
    const offsets = [];
    let length = 0;
    const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); length += b.length; };
    const obj = (n, body, stream) => {
      offsets[n] = length;
      push(n + ' 0 obj\n' + body + '\n');
      if (stream) { push('stream\n'); push(stream); push('\nendstream\n'); }
      push('endobj\n');
    };
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const n = images.length;
    // object numbers: 1 catalog, 2 pages, then per page: page, content, image
    const kids = images.map((_, i) => (3 + i * 3) + ' 0 R').join(' ');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [' + kids + '] /Count ' + n + ' >>');
    images.forEach((im, i) => {
      const pageN = 3 + i * 3, contN = pageN + 1, imgN = pageN + 2;
      const W = 595.28, H = W * im.height / im.width;
      const content = enc.encode('q ' + W.toFixed(2) + ' 0 0 ' + H.toFixed(2) + ' 0 0 cm /Im0 Do Q');
      obj(pageN, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + W.toFixed(2) + ' ' + H.toFixed(2) + '] ' +
        '/Resources << /XObject << /Im0 ' + imgN + ' 0 R >> >> /Contents ' + contN + ' 0 R >>');
      obj(contN, '<< /Length ' + content.length + ' >>', content);
      obj(imgN, '<< /Type /XObject /Subtype /Image /Width ' + im.width + ' /Height ' + im.height +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + im.bytes.length + ' >>', im.bytes);
    });
    const xref = length;
    const total = 3 + n * 3;
    let x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (let i = 1; i < total; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    push(x + 'trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF');
    return new Blob(parts, { type: 'application/pdf' });
  }
  global.makePdf = makePdf;
  if (typeof module !== 'undefined') module.exports = { makePdf };
})(typeof window !== 'undefined' ? window : globalThis);
