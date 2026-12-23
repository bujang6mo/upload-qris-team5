# Pembaca Resi QRIS
by NguyenHunter

Isi ID, paste (Ctrl+V) screenshot resi QRIS, lalu hasilnya jadi teks siap salin:

```
ID : 12345
Nama Merchant : INTAFI DIGITAL
Nama Acquirer : NOBU BANK
Nominal : 50,000
SN / Noref : 00F2002JY626
Terminal ID : A01
Waktu Transaksi : 20 Des 2026 , 17:48
```

Tanpa database. Gambar hanya diproses saat request berjalan, tidak disimpan.
Mendukung format resi SeaBank, BCA, GoPay, dan format lain yang mirip.

## Struktur

- `public/index.html` : halaman (login, kotak paste, hasil)
- `api/read-receipt.js` : fungsi serverless yang memanggil Claude Vision
- `vercel.json`, `package.json` : konfigurasi

## Deploy ke Vercel

1. Upload semua isi folder ini ke repository GitHub (`api` dan `public` harus berada di halaman utama repo).
2. Di Vercel: **Add New > Project**, pilih repository, lalu **Deploy**.
3. Buka **Settings > Environment Variables**, tambahkan:
   - `ANTHROPIC_API_KEY` : buat di https://console.anthropic.com
   - `ADMIN_PASSWORD` : password untuk masuk ke halaman ini
   - `EXPECTED_MERCHANT` (opsional) : misalnya `INTAFI DIGITAL`
   - `ANTHROPIC_MODEL` (opsional) : default `claude-sonnet-5-5`
4. **Redeploy** supaya environment variable terbaca.

## Aturan baca

- `SN / Noref` diambil dari "No. Referensi", "QRIS RRN", atau "RRN". Bukan "No. Transaksi", "ID transaksi", atau "Ref" panjang.
- Field yang tidak ada di resi (Acquirer, Terminal ID, Noref) dikosongkan.
- Waktu selalu ditulis `DD Mon YYYY , HH:MM` (detik dibuang). Ubah di fungsi `formatWaktu()` dan `buildText()`.
- Peringatan kuning muncul jika ada field tidak terbaca, gambar buram, atau merchant tidak sama dengan `EXPECTED_MERCHANT`.

## Catatan

- Halaman dilindungi `ADMIN_PASSWORD`; tanpa itu orang lain bisa memakai API key kamu.
- Resi bisa diedit/dipalsukan. Cocokkan nominal dan waktu dengan mutasi/notifikasi pembayaran asli sebelum mengirim voucher.     
