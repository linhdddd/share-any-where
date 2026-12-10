# ShareAnw

Ghép đôi máy Windows và macOS trong cùng mạng LAN để:

- **Gửi file & thư mục bằng kéo thả** — mã hóa đầu-cuối, có thanh tiến độ, hủy được, chống trùng tên.
- **Đồng bộ clipboard** (văn bản + ảnh), kèm **lịch sử clipboard** để **dùng lại** (copy về máy này) hoặc **gửi lại** sang máy kia.
- **Cửa sổ mini luôn nổi** để kéo thả nhanh mà không cần mở cửa sổ chính.
- **Điều khiển chung chuột & bàn phím (software KVM)** — đẩy con trỏ qua mép màn hình là điều khiển máy kia, như Universal Control. Cần build helper native (xem `native/README.md`).
- **Paste file qua clipboard** — Copy file ở máy này (Cmd/Ctrl+C trong Finder/Explorer), rồi Ctrl/Cmd+V ở máy kia là ra file. App tự truyền file sang và đặt lên clipboard máy kia. Cần build helper native. Giới hạn 300 MB mỗi lần (lớn hơn thì dùng kéo thả).

## Chạy

```bash
npm install
npm start
```

Mở app trên cả hai máy. Máy kia sẽ hiện trong mục **Trong mạng**. Bấm **Ghép đôi**, kiểm tra hai máy hiện **cùng mã 6 số**, rồi bấm **Đồng ý** trên máy kia. Từ đó trở đi:

- Kéo file hoặc thư mục vào thẻ thiết bị. Nếu chỉ có một máy đang online thì thả vào bất kỳ đâu trong cửa sổ cũng được.
- Copy ở máy này rồi paste ở máy kia. Có thể tắt hoặc bật đồng bộ clipboard trên thanh tiêu đề.
- File nhận được lưu ở `~/Downloads/ShareAnw`. Đổi thư mục này trong **Cài đặt**.

**Windows:** lần chạy đầu tiên Windows Firewall sẽ hỏi quyền. Hãy chọn cho phép mạng **Private**.

## Build bản cài

```bash
npm run dist:mac   # chạy trên Mac → dist/*.dmg
npm run dist:win   # nên chạy trên Windows → dist/*.exe (bản cài NSIS và bản portable)
```

## Nối thẳng hai máy bằng dây, không cần router

Một dây USB thường nối hai máy tính với nhau **không dùng được**. Có hai cách thay thế:
1. **Mỗi máy một adapter USB-to-Ethernet, nối với nhau bằng một dây LAN.** Hai máy tự nhận IP `169.254.x.x` và app tự tìm thấy nhau. Tốc độ khoảng 110 MB/s.
2. **Dây Thunderbolt/USB4**, khi cả hai máy đều hỗ trợ. Mac có sẵn "Thunderbolt Bridge". Windows thì còn tùy driver.

Nếu hai máy không tự thấy nhau (khác subnet, VPN…), nhập IP của máy kia vào ô **Kết nối**.

## Kiến trúc

| Phần | Cách làm |
|---|---|
| Tìm máy | UDP broadcast, cổng `47820` |
| Truyền dữ liệu | Raw TCP, cổng `47821`, mỗi khung gồm độ dài và payload |
| Mã hóa | X25519 tĩnh (định danh) và X25519 tạm thời (forward secrecy), dẫn qua HKDF-SHA256, rồi AES-256-GCM |
| Ghép đôi | So khớp mã số: mã 6 số tính từ khóa và nonce của cả hai bên, nên nếu có kẻ đứng giữa thì mã sẽ khác nhau |
| Gửi file | Mỗi lượt gửi dùng một kết nối riêng, chunk 1 MB, có backpressure, ghi ra `.part` rồi đổi tên khi xong |
| Clipboard | Poll mỗi 500 ms, gửi tới các máy đã ghép đôi, chống gửi lặp bằng chữ ký nội dung |
| KVM | Máy trạng thái trung lập (`input-share.js`) + helper native mỗi OS, nối qua cùng kênh mã hóa |

Mã nguồn: `src/core/` là phần lõi không phụ thuộc Electron (`node.js`, `secure-channel.js`, `transfer.js`, `discovery.js`, `store.js`, `input-share.js`, `kvm.js`). Phần Electron gồm `src/main.js`, `src/clipboard-sync.js`, `src/native/` và giao diện trong `src/renderer/`. Helper native: `native/mac` (Swift), `native/win` (C++) — xem `native/README.md`.

## Điều khiển chung chuột & bàn phím (KVM)

1. Build helper native cho máy của bạn: `sh native/mac/build.sh` (Mac) hoặc `native\win\build.bat` (Windows). Chi tiết + quyền hạn: `native/README.md`.
2. Trong app, mục **Điều khiển chuột & bàn phím**: chọn thiết bị, chọn bố cục (máy kia ở bên trái/phải), bấm **Bật**.
3. Đẩy con trỏ kịch mép là sang máy kia; văn bản clipboard tự đồng bộ nên paste được hai chiều. File thì kéo vào cửa sổ mini.
4. macOS cần cấp quyền **Accessibility + Input Monitoring** (app sẽ nhắc và mở sẵn trang cài đặt).

## Test

```bash
npm test          # lõi + bảo mật + input-share (pair, file/thư mục 200 MB, hủy, clipboard, path traversal, giả mạo, KVM state machine)
npm run e2e       # 2 instance Electron thật: tìm máy, pair qua UI, kéo thả OS, clipboard replay, hủy pair
npm run test:native   # smoke test helper native: KVM + clipboard-file (chạy trên đúng OS sau khi build)
```

`npm test` chạy 5 bộ: core, bảo mật, input-share, kvm, clip-files (truyền file clipboard giữa 2 node).

## Chưa có

- Resume khi đứt mạng giữa chừng (gửi lại từ byte cuối).
- Icon tray/menu bar và tự cập nhật.
- Paste file qua clipboard trên Wayland (Linux) — hiện chỉ Mac + Windows.
