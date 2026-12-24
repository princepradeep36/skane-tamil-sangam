// "Download QR code": saves the family's entrance QR code as one PNG picture (QR code, name,
// registration number and people), so guests can keep it in their photos and show it offline.
// Usage: QrDownload.button(qrContainer, info) returns the button (on iPhone, with a hint under it); info = { event, name, ref, code,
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
        return [clean(info.event) || 'Event', 'QR', clean(info.ref)].filter(Boolean).join('-') + '.jpg';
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

    // iPhone/iPad: a plain download only lands in the Files app, so open the share sheet with the
    // picture, where "Save Image" puts it in Photos. Android: the JPEG download goes to Downloads,
    // which the Gallery / Google Photos show. The picture is a JPEG (white background).
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
    function jpegFile(card, name) {
        // Built synchronously so the share sheet still counts as opened by the tap.
        const data = card.toDataURL('image/jpeg', 0.92);
        const bin = atob(data.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new File([bytes], name, { type: 'image/jpeg' });
    }
    function saveByLink(file) {
        const a = document.createElement('a');
        a.download = file.name;
        a.href = URL.createObjectURL(file);
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    function download(container, info) {
        const qr = sharpQr(container, info);
        if (!qr) { alert('The QR code is not ready yet. Please try again in a moment.'); return; }
        const card = drawCard(qr, info);
        // JPEG has no transparency: paint white under the card.
        const flat = document.createElement('canvas');
        flat.width = card.width; flat.height = card.height;
        const ctx = flat.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, flat.width, flat.height); ctx.drawImage(card, 0, 0);
        const file = jpegFile(flat, fileName(info));
        if (isIos && navigator.canShare && navigator.canShare({ files: [file] })) {
            navigator.share({ files: [file] }).catch(err => { if (err && err.name !== 'AbortError') saveByLink(file); });
            return;
        }
        saveByLink(file);
    }

    function button(container, info, className) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = className || 'qr-download-btn';
        b.textContent = isIos ? '⬇️ Save QR code to Photos' : '⬇️ Download QR code';
        b.addEventListener('click', () => download(container, info));
        if (!isIos) return b;
        // Tell iPhone users which option in the share sheet saves it.
        const wrap = document.createElement('div');
        wrap.style.textAlign = 'center';
        const hint = document.createElement('div');
        hint.textContent = 'Then tap "Save Image".';
        hint.style.cssText = 'margin-top:6px;font-size:.85rem;color:#667085';
        wrap.append(b, hint);
        return wrap;
    }

    window.QrDownload = { button, download };
})();
