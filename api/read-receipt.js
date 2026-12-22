// Vercel Serverless Function: membaca screenshot resi QRIS lewat Claude Vision.
// Tidak ada database dan tidak ada penyimpanan: gambar hanya lewat di memori
// selama request berjalan, lalu dibuang.

const crypto = require('crypto');

const API_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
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
Jika gambar BUKAN bukti transaksi, balas {"error":"bukan bukti transaksi"}`;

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

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const { ADMIN_PASSWORD, ANTHROPIC_API_KEY, EXPECTED_MERCHANT } = process.env;
  if (!ADMIN_PASSWORD || !ANTHROPIC_API_KEY) {
    return res.status(500).json({
      error: 'Server belum dikonfigurasi: isi ADMIN_PASSWORD dan ANTHROPIC_API_KEY di Environment Variables Vercel.',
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

  let apiRes;
  try {
    apiRes = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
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
    return res.status(502).json({ error: 'Tidak bisa menghubungi layanan AI.' });
  }

  if (!apiRes.ok) {
    console.error('Anthropic API status', apiRes.status); // tanpa isi gambar
    return res.status(502).json({ error: `Gagal membaca gambar (error AI ${apiRes.status}).` });
  }

  const out = await apiRes.json();
  const text = (out.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');

  const match = text.match(/\{[\s\S]*\}/);
  let parsed;
  try {
    parsed = JSON.parse(match ? match[0] : text);
  } catch (err) {
    return res.status(502).json({ error: 'Hasil baca tidak bisa diproses, coba paste ulang.' });
  }

  if (parsed.error) {
    return res.status(422).json({ error: 'Gambar ini sepertinya bukan bukti transaksi.' });
  }

  const data = {
    merchant: clean(parsed.merchant),
    acquirer: clean(parsed.acquirer),
    nominal: toNominal(parsed.nominal),
    sn_noref: clean(parsed.sn_noref).replace(/\s+/g, ''),
    terminal_id: clean(parsed.terminal_id).replace(/\s+/g, ''),
    waktu: formatWaktu(parsed.tanggal, parsed.jam),
  };

  const warnings = [];
  if (!data.nominal) warnings.push('Nominal tidak terbaca.');
  if (!data.sn_noref) warnings.push('SN / Noref tidak terbaca atau tidak ada di resi ini.');
  if (!data.waktu) warnings.push('Waktu transaksi tidak terbaca.');

  // Field yang ditandai ragu oleh AI (gambar buram / resolusi rendah).
  const unsure = new Set(
    (Array.isArray(parsed.ragu) ? parsed.ragu : []).map((f) => LABELS[f]).filter(Boolean)
  );
  unsure.forEach((label) => warnings.push(`${label} kurang jelas, cek ulang manual.`));

  if (
    EXPECTED_MERCHANT &&
    !data.merchant.toLowerCase().includes(EXPECTED_MERCHANT.toLowerCase())
  ) {
    warnings.push(`Merchant "${data.merchant}" tidak sama dengan "${EXPECTED_MERCHANT}".`);
  }

  return res.status(200).json({ ...data, warnings });
};
