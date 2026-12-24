// "Download QR code": saves the family's entrance QR code as one PNG picture (QR code, name,
// registration number and people), so guests can keep it in their photos and show it offline.
// Usage: QrDownload.button(qrContainer, info) returns a <button>; info = { event, name, ref, code,
// adults, kids612, kidsUnder6, people, text } (text = what the QR code encodes). The QR code itself is the canvas qrcode.js drew in qrContainer.
(function () {
    function qrCanvas(container) {
        const canvas = container && container.querySelector('canvas');
        if (canvas && canvas.width) return canvas;
        const img = container && container.querySelector('img');
        if (img && img.complete && img.naturalWidth) {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            c.getContext('2d').drawImage(img, 0, 0);
            return c;
        }
        return null;
    }

    function roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    }

    // Shrinks the font until the text fits the width.
    function fitText(ctx, text, x, y, maxWidth, size, weight, color) {
        let s = size;
        do { ctx.font = `${weight} ${s}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`; s -= 2; }
        while (ctx.measureText(text).width > maxWidth && s > 12);
        ctx.fillStyle = color;
        ctx.fillText(text, x, y);
    }

    function drawCard(qr, info) {
        const W = 900, pad = 60, qrSize = 600;
        const hasPeople = info.people != null;
        const H = 1240 + (hasPeople ? 0 : -150);
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const ctx = c.getContext('2d');
        ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#003d80'; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#ffffff'; roundRect(ctx, 24, 24, W - 48, H - 48, 36); ctx.fill();

        let y = 115;
        fitText(ctx, info.event ? `${info.event} · Your QR code` : 'Your QR code', W / 2, y, W - 2 * pad, 50, 800, '#003d80');
        y += 62;
        fitText(ctx, `${info.name || ''}${info.ref ? ` · Reg no.# ${info.ref}` : ''}`, W / 2, y, W - 2 * pad, 34, 600, '#44403c');

        if (hasPeople) {
            y += 40;
            const cells = [[info.adults, 'Adults'], [info.kids612, 'Kids 6–12'], [info.kidsUnder6, 'Kids under 6'], [info.people, 'Total']];
            const gap = 14, cw = (W - 2 * pad - 3 * gap) / 4, ch = 110;
            cells.forEach(([n, label], i) => {
                const x = pad + i * (cw + gap);
                ctx.fillStyle = '#f1f5f9'; roundRect(ctx, x, y, cw, ch, 18); ctx.fill();
                ctx.fillStyle = '#003d80'; ctx.font = '800 48px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
                ctx.fillText(String(n == null ? 0 : n), x + cw / 2, y + 58);
                ctx.fillStyle = '#475569'; ctx.font = '700 22px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
                ctx.fillText(label, x + cw / 2, y + 92);
            });
            y += ch;
        }

        y += 30;
        const qx = (W - qrSize) / 2;
        ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#e5e7eb'; ctx.lineWidth = 2;
        roundRect(ctx, qx - 25, y, qrSize + 50, qrSize + 50, 24); ctx.fill(); ctx.stroke();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(qr, qx, y + 25, qrSize, qrSize);
        y += qrSize + 50;

        if (info.code) { y += 42; fitText(ctx, info.code, W / 2, y, W - 2 * pad, 26, 500, '#78716c'); }
        y += 60;
        fitText(ctx, 'Show this QR code at the entrance to check in.', W / 2, y, W - 2 * pad, 30, 700, '#1c1917');
        return c;
    }

    function fileName(info) {
        const clean = s => String(s || '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
        return [clean(info.event) || 'Event', 'QR', clean(info.ref)].filter(Boolean).join('-') + '.png';
    }

    // A sharp copy of the QR code at full size when its text is known; else the one on the page.
    function sharpQr(container, info) {
        if (info.text && typeof QRCode !== 'undefined') {
            const div = document.createElement('div');
            new QRCode(div, { text: info.text, width: 600, height: 600, correctLevel: QRCode.CorrectLevel.M });
            const c = div.querySelector('canvas');
            if (c && c.width) return c;
        }
        return qrCanvas(container);
    }

    function download(container, info) {
        const qr = sharpQr(container, info);
        if (!qr) { alert('The QR code is not ready yet. Please try again in a moment.'); return; }
        const card = drawCard(qr, info);
        const name = fileName(info);
        const save = blob => {
            const a = document.createElement('a');
            a.download = name;
            a.href = blob ? URL.createObjectURL(blob) : card.toDataURL('image/png');
            document.body.appendChild(a); a.click(); a.remove();
            if (blob) setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        };
        if (card.toBlob) card.toBlob(save, 'image/png'); else save(null);
    }

    function button(container, info, className) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = className || 'qr-download-btn';
        b.textContent = '⬇️ Download QR code';
        b.addEventListener('click', () => download(container, info));
        return b;
    }

    window.QrDownload = { button, download };
})();
