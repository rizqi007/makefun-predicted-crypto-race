# Strategi — predicted-crypto-race-01

Bot trading paper di predicted.gg untuk BTC-USD, ETH-USD, dan SOL-USD.
Skor race memakai MPPM dengan gamma=10, yang menghukum drawdown jauh
lebih berat daripada memberi reward ke gain — jadi strategi ini sengaja
konservatif: exposure kecil, cepat keluar, dan tidak mengejar return besar.

## Kenapa long-only momentum

- Sinyal per simbol dari candle 15 menit Coinbase: EMA cepat (8) vs EMA
  lambat (32) plus return 4 jam. Posisi long hanya dibuka bila keduanya
  positif (EMA cepat di atas EMA lambat *dan* return 4 jam > 0).
- Long-only menghindari risiko short squeeze dan biaya/kompleksitas posisi
  short di jendela race yang pendek. Saat tren turun, target = 0 (cash),
  yang untuk MPPM gamma=10 jauh lebih baik daripada memaksakan trade.
- Kekuatan sinyal (spread EMA + return 4 jam, diskalakan ke 0–1) menentukan
  ukuran posisi: sinyal lemah = posisi kecil, sinyal kuat = posisi lebih
  besar. Ini menyaring noise sideways yang biasanya menggerus PnL lewat
  churn.

## Sizing konservatif untuk MPPM gamma=10

- Cap per simbol 20% equity, cap total default 45% equity
  (`MAX_TOTAL_FRAC`), diskalakan proporsional bila sinyal ketiganya kuat.
- Order di-slice maksimal 3.000 USD notional per order dan di-poll tiap
  180 detik, jadi exposure terbangun bertahap (fill bertahap) dan bot bisa
  berhenti menambah bila sinyal berbalik.
- Delta di bawah 1,5% equity diabaikan supaya tidak churn untuk
  penyesuaian kecil.

## Risk guard

- Equity awal dicatat saat bot start. Bila drawdown melewati 0,6% atau
  gain melewati 1,2% dari equity awal, semua posisi di-flatten dan bot
  berhenti trading (tetap loop memantau). Dengan gamma=10, mengunci gain
  kecil yang bersih dan memotong drawdown lebih awal bernilai lebih
  daripada membiarkan PnL berayun.

## Flatten sebelum deadline

- `FLATTEN_AT_UTC` (ISO) diisi waktu sebelum deadline race: begitu waktu
  UTC melewatinya, bot menjual semua posisi (sell memakai qty yang
  dimiliki, per slice) lalu keluar bersih, supaya tidak ada posisi terbuka
  yang dinilai di harga penutupan yang tidak terkontrol.

## Tagging

- Setiap order memakai `client_order_id` berformat `mf1.<commit8>.<n>`
  dengan `n` naik monoton, supaya ≥80% order ter-tag ke commit entry ini
  sesuai syarat race. Bind awal memakai nonce deterministik `mf1:...`
  (lihat `node/bind.mjs`) yang ditulis ke `PREDICTED.json` dan disalin
  `main.py` ke `/output/` untuk sandbox make.fun.

---

*English summary: long-only 15m EMA + 4h-return momentum on BTC/ETH/SOL,
signal-scaled sizing capped at 20% per symbol / 45% total, 3,000 USD order
slices, a -0.6% / +1.2% equity guard that flattens and stops, flatten-all
before the deadline via `FLATTEN_AT_UTC`, and every order tagged
`mf1.<commit8>.<n>` — all tuned for MPPM gamma=10, where avoiding drawdown
matters more than chasing upside.*
