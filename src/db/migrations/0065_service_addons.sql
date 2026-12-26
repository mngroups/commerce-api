-- Three setup extras as add-ons, at the prices agreed on 2026-12-26. Inactive: operators read the
-- copy, then activate them. Site migration and custom themes are quoted, so they are not here.
INSERT INTO "addons" ("code", "name", "tagline", "summary", "description", "highlights", "icon", "color", "price", "form_fields", "active", "position") VALUES
('products-50', 'Terima Beres: Tambah 50 Produk', 'Etalase terisi, Anda fokus jualan',
'Kirim datanya sekali, tim kami yang memasukkan 50 produk ke toko Anda, lengkap dengan foto dan varian.',
'Punya banyak produk tapi belum sempat memasukkannya satu per satu? Serahkan ke tim kami. Cukup kirim satu link spreadsheet berisi data produk dan link folder fotonya.

Produk dengan lebih dari 5 foto atau 10 varian dihitung dua. Pastikan batas jumlah produk di paket Anda masih cukup. Foto dan data produk disiapkan oleh Anda.',
ARRAY['50 produk dimasukkan oleh tim kami', 'Sampai 5 foto dan 10 varian per produk', 'Nama, harga, stok, dan deskripsi sesuai data Anda', 'Cukup kirim data sekali, dalam satu spreadsheet']::text[],
'store', 'teal', 250000, '{contact_whatsapp,material_link,notes}', false, 3),
('seo-products-50', 'SEO 50 Produk: Siap Dicari di Google', 'Untuk paket Tumbuh ke atas',
'Judul dan deskripsi SEO untuk 50 produk, ditulis tim kami supaya calon pembeli lebih mudah paham isi toko Anda.',
'Di hasil pencarian, judul dan deskripsi adalah kesan pertama produk Anda. Tim kami menuliskannya agar jelas, menarik, dan sesuai dengan kata yang dipakai calon pembeli.

Khusus paket Tumbuh ke atas. Tulis produk yang ingin didahulukan di catatan. Peringkat di Google ditentukan oleh Google, jadi posisi tertentu tidak bisa kami janjikan.',
ARRAY['Judul SEO untuk 50 produk', 'Deskripsi SEO yang mengajak calon pembeli mengeklik', 'Kata kunci disesuaikan dengan tiap produk', 'Langsung dipasang di toko Anda']::text[],
'search', 'blue', 150000, '{contact_whatsapp,material_link,notes}', false, 4),
('revision-round', 'Poles Lagi: 1 Putaran Revisi', 'Sentuhan ekstra untuk tampilan toko',
'Ada yang ingin diubah dari tampilan toko? Kirim satu daftar, tim kami yang mengerjakan semuanya.',
'Warna kurang pas, banner perlu diganti, atau urutan halaman ingin dirapikan? Kumpulkan semua permintaan dalam satu daftar, lalu tim kami mengerjakannya sekaligus.

Satu putaran berarti satu daftar yang dikirim sekaligus. Permintaan yang menyusul dihitung sebagai putaran baru. Tidak termasuk kode khusus atau tema baru yang dibuat dari nol.',
ARRAY['Satu daftar revisi, dikerjakan sekaligus', 'Warna dan logo', 'Teks dan gambar', 'Urutan bagian halaman, atau ganti ke tema lain di paket Anda']::text[],
'palette', 'violet', 250000, '{contact_whatsapp,attachments,material_link,notes}', false, 5)
ON CONFLICT ("code") DO NOTHING;
