// Vercel Serverless Function: membaca screenshot resi QRIS lewat AI vision.
// Mendukung Google Gemini (ada tier gratis) dan Anthropic Claude.
// Mode Gemini membaca resi DUA KALI secara paralel dengan model berbeda lalu
// mencocokkan hasilnya. Jika ada selisih, muncul peringatan agar dicek manual.
// Tidak ada database dan tidak ada penyimpanan: gambar hanya lewat di memori
// selama request berjalan, lalu dibuang.

const crypto = require('crypto');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
// Jika model ini tidak ditemukan, ganti lewat Environment Variable GEMINI_MODEL
// (lihat nama model terbaru di https://ai.google.dev/gemini-api/docs/models).
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
// Model cadangan sekaligus model pembanding untuk pembacaan kedua.
const GEMINI_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.5-flash-lite')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
// Tingkat "berpikir" Gemini 3: 'minimal' (tercepat), 'low' (default), 'medium', atau 'off'.
const GEMINI_THINKING = (process.env.GEMINI_THINKING || 'low').toLowerCase();
// Isi GEMINI_VERIFY=off untuk mematikan pembacaan ganda (lebih hemat kuota, tanpa verifikasi silang).
const GEMINI_VERIFY = (process.env.GEMINI_VERIFY || 'on').toLowerCase() !== 'off';
const TOTAL_BUDGET_MS = 26000; // batas total di bawah maxDuration Vercel (30 detik)
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 4 * 1024 * 1024; // batas body Vercel sekitar 4,5 MB

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const LABELS = {
  merchant: 'Nama Merchant',
  acquirer: 'Nama Acquirer',
  nominal: 'Nominal',
  sn_noref: 'SN / Noref',
  terminal_id: 'Terminal ID',
  tanggal: 'Waktu Transaksi',
  jam: 'Waktu Transaksi',
  waktu: 'Waktu Transaksi',
};

const PROMPT = `Ini adalah screenshot bukti transaksi QRIS dari aplikasi bank atau e-wallet Indonesia (SeaBank, BCA, GoPay, dan lainnya). Format tiap aplikasi berbeda.
Ambil datanya dan balas HANYA dengan satu objek JSON (tanpa teks lain, tanpa code fence):
{
  "merchant": "",
  "acquirer": "",
  "nominal": 0,
  "sn_noref": "",
  "terminal_id": "",
  "tanggal": "YYYY-MM-DD",
  "jam": "HH:MM:SS atau HH:MM",
  "ragu": []
}

Cara mengisi tiap field:
- merchant: nama toko penerima, dari baris "Ke", "Pembayaran ke", atau "Merchant Name" (di GoPay juga judul di bagian atas). Tanpa nama kota atau lokasi.
- acquirer: dari baris "Nama Acquirer", "Acquirer Name", atau "Pengakuisisi". Isi "" jika resi tidak punya baris tersebut.
- nominal: jumlah yang dibayar sebagai angka bulat tanpa Rp, titik, atau koma. Abaikan desimal ",00" (Rp460.000,00 menjadi 460000). Abaikan teks promo seperti "Anda menyimpan ...".
- sn_noref: nomor referensi QRIS, yaitu isi baris "No. Referensi", "QRIS RRN", atau "RRN". JANGAN ambil "No. Transaksi", "ID transaksi", "Ref" yang panjang, "Merchant PAN", atau "Customer PAN". Jika tidak ada baris yang cocok, isi "". Salin persis karakter demi karakter tanpa spasi. Hati-hati membedakan huruf O dengan angka 0, serta huruf I atau l dengan angka 1.
- terminal_id: hanya dari baris "Terminal ID". Isi "" jika tidak ada.
- tanggal dan jam: waktu transaksi di dalam resi. Ubah ke YYYY-MM-DD dan HH:MM:SS (atau HH:MM jika resi tanpa detik). Tanggal Indonesia ditulis hari/bulan/tahun (03/12/2026 berarti 3 Desember 2026). Singkatan bulan: Jan, Feb, Mar, Apr, Mei, Jun, Jul, Agu, Sep, Okt, Nov, Des. Jam "0:18" menjadi "00:18". Abaikan zona waktu seperti WIB. Jika tanggal dan jam ada di baris terpisah (GoPay), gabungkan keduanya.
- ragu: daftar nama field (misalnya "sn_noref") yang karakternya kurang jelas karena gambar buram atau resolusi rendah. Isi [] jika semuanya jelas.

Abaikan: status bar HP (jam, baterai, sinyal; jam di status bar BUKAN waktu transaksi), nama dan rekening pengirim ("Dari", "Customer PAN"), banner promo, tombol, dan iklan.
Nomor yang terpotong ke baris kedua harus disambung tanpa spasi.
Jika suatu field tidak terbaca, isi "" (untuk nominal isi 0). Jangan menebak.
Gambar ini bisa berisi DUA screenshot dari resi yang SAMA, disusun berdampingan dari kiri ke kanan dan dipisah garis abu-abu (resi yang panjang sering terpotong jadi dua screenshot). Gabungkan informasi dari keduanya: misalnya nominal ada di screenshot kiri dan tanggal di screenshot kanan. Jika kedua sisi jelas menunjukkan transaksi yang berbeda, balas {"error":"transaksi berbeda"}.
Jika gambar BUKAN bukti transaksi, balas {"error":"bukan bukti transaksi"}`;

/* ---------- Penyedia AI ---------- */

class UpstreamError extends Error {
  constructor(status, message, retryable) {
    super(message);
    this.status = status;
    this.retryable = !!retryable;
  }
}

async function askAnthropic(image, mediaType) {
  let r;
  try {
    r = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: 600,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
              { type: 'text', text: PROMPT },
            ],
          },
        ],
      }),
    });
  } catch (err) {
    throw new UpstreamError(
      504,
      err && err.name === 'TimeoutError' ? 'AI terlalu lama merespons, coba lagi.' : 'Tidak bisa menghubungi layanan AI.'
    );
  }
  if (!r.ok) {
    console.error('Anthropic API status', r.status); // tanpa isi gambar
    throw new UpstreamError(502, `Gagal membaca gambar (error AI ${r.status}).`);
  }
  const out = await r.json();
  return (out.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

async function geminiOnce(model, image, mediaType, timeoutMs, thinking) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { inline_data: { mime_type: mediaType, data: image } },
              { text: PROMPT },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
        },
      }),
    });
  } catch (err) {
    throw new UpstreamError(
      504,
      err && err.name === 'TimeoutError' ? 'AI terlalu lama merespons, coba lagi.' : 'Tidak bisa menghubungi layanan AI.',
      true
    );
  }
  if (!r.ok) {
    console.error('Gemini API status', r.status, 'model', model); // tanpa isi gambar
    if (r.status === 429) {
      throw new UpstreamError(429, 'Batas pemakaian gratis Gemini tercapai. Tunggu beberapa saat lalu coba lagi.', true);
    }
    if (r.status === 404) {
      throw new UpstreamError(502, `Model Gemini "${model}" tidak ditemukan. Ganti GEMINI_MODEL di Environment Variables Vercel.`, true);
    }
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      const e = new UpstreamError(502, `Permintaan ke Gemini ditolak (${r.status}). Periksa GEMINI_API_KEY dan GEMINI_MODEL.`, false);
      e.badRequest = r.status === 400;
      throw e;
    }
    throw new UpstreamError(502, `Server Gemini sedang sibuk (error ${r.status}). Coba lagi sebentar.`, true);
  }
  const out = await r.json();
  const cand = (out.candidates && out.candidates[0]) || {};
  const parts = (cand.content && cand.content.parts) || [];
  const text = parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');
  if (!text) {
    const reason = (out.promptFeedback && out.promptFeedback.blockReason) || cand.finishReason || 'kosong';
    throw new UpstreamError(502, `Gemini tidak mengembalikan hasil (${reason}). Coba paste ulang.`, true);
  }
  return text;
}

// Coba model berurutan sesuai daftar; lanjut ke model berikutnya jika gagal karena
// sibuk / kena batas / tidak ditemukan.
async function askGemini(image, mediaType, models) {
  const thinking = GEMINI_THINKING === 'off' ? null : GEMINI_THINKING;
  const started = Date.now();
  let lastErr;
  for (const model of models) {
    const remaining = TOTAL_BUDGET_MS - (Date.now() - started);
    if (remaining < 3000) break;
    try {
      try {
        return await geminiOnce(model, image, mediaType, Math.min(7000, remaining), thinking);
      } catch (err) {
        // Model tidak mendukung pengaturan thinking? Ulangi tanpa pengaturan itu.
        if (!(err && err.badRequest && thinking)) throw err;
        const left = TOTAL_BUDGET_MS - (Date.now() - started);
        if (left < 3000) throw err;
        return await geminiOnce(model, image, mediaType, Math.min(7000, left), null);
      }
    } catch (err) {
      lastErr = err;
      if (!(err instanceof UpstreamError) || !err.retryable) throw err;
    }
  }
  throw lastErr || new UpstreamError(502, 'Gagal menghubungi Gemini.', false);
}

/* ---------- Pembantu ---------- */

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Menerima angka atau teks seperti "460.000,00", "Rp 50.000", "460000.00".
function toNominal(v) {
  if (typeof v === 'number') return Math.round(v);
  let s = String(v || '').replace(/rp/i, '').replace(/\s/g, '');
  s = s.replace(/,\d{1,2}$/, ''); // desimal gaya Indonesia: ",00"
  s = s.replace(/^(\d+)\.\d{1,2}$/, '$1'); // desimal tanpa pemisah ribuan: "460000.00"
  const digits = s.replace(/\D/g, '');
  return digits ? parseInt(digits, 10) : 0;
}

function clean(v) {
  return String(v == null ? '' : v).trim();
}

// Hasil: "20 Des 2026, 00:18" (detik dibuang). Kosong jika tanggal/jam tidak valid.
function formatWaktu(tanggal, jam) {
  const d = clean(tanggal).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const t = clean(jam).match(/^(\d{1,2}):(\d{2})/);
  if (!d || !t) return '';
  const month = parseInt(d[2], 10);
  if (month < 1 || month > 12) return '';
  return `${d[3]} ${MONTHS[month - 1]} ${d[1]}, ${t[1].padStart(2, '0')}:${t[2]}`;
}

// Ubah teks balasan AI menjadi objek; null jika bukan objek JSON yang valid.
function parseModelJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  try {
    const p = JSON.parse(m ? m[0] : text);
    if (p && typeof p === 'object' && !Array.isArray(p)) return p;
  } catch (err) {
    /* abaikan */
  }
  return null;
}

function toFields(parsed) {
  return {
    merchant: clean(parsed.merchant),
    acquirer: clean(parsed.acquirer),
    nominal: toNominal(parsed.nominal),
    sn_noref: clean(parsed.sn_noref).replace(/\s+/g, ''),
    terminal_id: clean(parsed.terminal_id).replace(/\s+/g, ''),
    waktu: formatWaktu(parsed.tanggal, parsed.jam),
  };
}

// Bandingkan dua pembacaan; kembalikan daftar field yang berbeda beserta kedua nilainya.
function diffFields(a, b) {
  const norm = (v) => String(v).replace(/\s+/g, ' ').trim().toLowerCase();
  const keys = ['merchant', 'acquirer', 'nominal', 'sn_noref', 'terminal_id', 'waktu'];
  return keys
    .filter((k) => norm(a[k]) !== norm(b[k]))
    .map((k) => ({ label: LABELS[k], a: a[k], b: b[k] }));
}

/* ---------- Handler ---------- */

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const { ADMIN_PASSWORD, ANTHROPIC_API_KEY, GEMINI_API_KEY, AI_PROVIDER, EXPECTED_MERCHANT } = process.env;

  // Pilih penyedia: AI_PROVIDER ("gemini" / "anthropic"), atau otomatis sesuai key yang terisi.
  const provider = clean(AI_PROVIDER || (GEMINI_API_KEY ? 'gemini' : 'anthropic')).toLowerCase();
  const keyName = provider === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY';
  const hasKey = provider === 'gemini' ? GEMINI_API_KEY : ANTHROPIC_API_KEY;

  if (!ADMIN_PASSWORD || !hasKey) {
    return res.status(500).json({
      error: `Server belum dikonfigurasi: isi ADMIN_PASSWORD dan ${keyName} di Environment Variables Vercel.`,
    });
  }

  // Proteksi sederhana supaya API key tidak bisa dipakai orang lain.
  if (!safeEqual(req.headers['x-admin-password'] || '', ADMIN_PASSWORD)) {
    await new Promise((r) => setTimeout(r, 600)); // perlambat tebak-tebakan password
    return res.status(401).json({ error: 'Password salah.' });
  }

  if (req.method === 'GET') return res.status(200).json({ ok: true });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

  const { image, mediaType } = req.body || {};
  if (typeof image !== 'string' || !image) {
    return res.status(400).json({ error: 'Gambar tidak ditemukan.' });
  }
  if (!ALLOWED_TYPES.has(mediaType)) {
    return res.status(400).json({ error: 'Format gambar harus JPEG, PNG, atau WebP.' });
  }
  if (image.length > MAX_BASE64_LENGTH) {
    return res.status(413).json({ error: 'Gambar terlalu besar.' });
  }

  // Jalankan pembacaan: Gemini = dua pembacaan paralel dengan model berbeda, Claude = satu.
  let jobs;
  if (provider === 'gemini') {
    const models = [...new Set([GEMINI_MODEL, ...GEMINI_FALLBACKS])];
    jobs = [askGemini(image, mediaType, models)];
    if (GEMINI_VERIFY && models.length >= 2) {
      jobs.push(askGemini(image, mediaType, [models[1], models[0], ...models.slice(2)]));
    }
  } else {
    jobs = [askAnthropic(image, mediaType)];
  }
  const settled = await Promise.allSettled(jobs);

  const reads = []; // pembacaan yang valid
  let notReceipt = 0;
  let differentTx = false;
  let unparsable = 0;
  let firstError = null;
  for (const s of settled) {
    if (s.status === 'rejected') {
      if (!firstError) firstError = s.reason;
      continue;
    }
    const parsed = parseModelJson(s.value);
    if (!parsed) unparsable += 1;
    else if (parsed.error) {
      notReceipt += 1;
      if (/berbeda/i.test(String(parsed.error))) differentTx = true;
    }
    else reads.push({ parsed, data: toFields(parsed) });
  }

  if (!reads.length) {
    if (notReceipt) {
      return res.status(422).json({
        error: differentTx
          ? 'Kedua gambar sepertinya berasal dari transaksi yang berbeda.'
          : 'Gambar ini sepertinya bukan bukti transaksi.',
      });
    }
    if (firstError instanceof UpstreamError) return res.status(firstError.status).json({ error: firstError.message });
    if (firstError) {
      console.error('Kesalahan tak terduga', firstError && firstError.message);
      return res.status(502).json({ error: 'Terjadi kesalahan saat membaca gambar.' });
    }
    return res.status(502).json({ error: 'Hasil baca tidak bisa diproses, coba paste ulang.' });
  }

  const primary = reads[0];
  const data = primary.data;
  const warnings = [];

  if (!data.nominal) warnings.push('Nominal tidak terbaca.');
  if (!data.sn_noref) warnings.push('SN / Noref tidak terbaca atau tidak ada di resi ini.');

  if (!data.waktu) warnings.push('Waktu transaksi tidak terbaca.');

  // Verifikasi silang antar pembacaan.
  const expectedReads = jobs.length;
  let verification = 'tunggal';
  if (reads.length >= 2) {
    const diffs = diffFields(reads[0].data, reads[1].data);
    if (diffs.length) {
      verification = 'berbeda';
      diffs.forEach((d) =>
        warnings.push(`Dua pembacaan AI berbeda pada ${d.label}: "${d.a}" dan "${d.b}". Cek manual dengan gambar.`)
      );
    } else {
      verification = 'cocok';
    }
  } else if (expectedReads >= 2) {
    warnings.push('Hanya satu pembacaan AI yang berhasil, hasil belum diverifikasi silang. Cek manual dengan gambar.');
  }
  if (notReceipt && reads.length) {
    warnings.push('Salah satu pembacaan AI menilai gambar ini bukan bukti transaksi. Cek manual.');
  }

  // Field yang ditandai ragu oleh AI (gambar buram / resolusi rendah).
  const unsure = new Set();
  reads.forEach((r) =>
    (Array.isArray(r.parsed.ragu) ? r.parsed.ragu : []).forEach((f) => LABELS[f] && unsure.add(LABELS[f]))
  );
  unsure.forEach((label) => warnings.push(`${label} kurang jelas, cek ulang manual.`));

  if (
    EXPECTED_MERCHANT &&
    !data.merchant.toLowerCase().includes(EXPECTED_MERCHANT.toLowerCase())
  ) {
    warnings.push(`Merchant "${data.merchant}" tidak sama dengan "${EXPECTED_MERCHANT}".`);
  }

  return res.status(200).json({ ...data, warnings, verification });
}

// Pembungkus: kegagalan apa pun tetap dibalas sebagai JSON dengan alasan yang terbaca.
module.exports = async function handler(req, res) {
  try {
    return await handle(req, res);
  } catch (err) {
    console.error('Kesalahan handler', err && err.stack ? err.stack : err);
    if (!res.headersSent) {
      return res.status(500).json({ error: `Kesalahan server: ${(err && err.message) || 'tidak diketahui'}` });
    }
  }
};
