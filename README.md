# Tổng hợp API unoffice Zalo (`zca-js`) — tiếng Việt

> Nguồn tham chiếu: https://tdung.gitbook.io/zca-js (và danh sách API từ `zca-js@2.1.2`).  
> Đây là API **không chính thức** cho Zalo, có rủi ro bị giới hạn hoặc khóa tài khoản.

## 1) Bắt đầu nhanh

### Khởi tạo và đăng nhập

```js
import { Zalo } from "zca-js";

const zalo = new Zalo();

// Cách 1: login bằng QR
const api = await zalo.loginQR({}, (event) => {
  // xử lý QRCodeGenerated, QRCodeScanned, QRCodeExpired...
});

// Cách 2: login bằng credentials đã lưu
// const api = await zalo.login({ imei, cookie, userAgent });
```

### Lắng nghe tin nhắn realtime

```js
api.listener.on("message", (message) => {
  console.log(message);
});

api.listener.start({ retryOnClose: true });
```

### Gửi tin nhắn cơ bản

```js
await api.sendMessage({ msg: "Xin chào" }, threadId, threadType);
```

---

## 2) Nguyên tắc đọc nhanh danh sách API

- `get*`: lấy dữ liệu.
- `create*`: tạo mới.
- `update*`/`edit*`/`change*`: chỉnh sửa.
- `delete*`/`remove*`: xóa hoặc gỡ.
- `send*`: gửi dữ liệu/tương tác.
- `set*`: thiết lập trạng thái.

---

## 3) Danh sách đầy đủ API (tóm tắt + hướng dẫn ngắn)

## A. Đăng nhập, phiên, hệ thống

- `login(credentials)` (lớp `Zalo`): đăng nhập bằng cookie/imei/userAgent đã lưu.
- `loginQR(options, callback)` (lớp `Zalo`): đăng nhập bằng QR và nhận event qua callback.
- `fetchAccountInfo`: lấy thông tin tài khoản sau login để kiểm tra phiên.
- `getContext`: lấy context runtime hiện tại của phiên.
- `getCookie`: lấy cookie đang dùng.
- `getOwnId`: lấy Zalo ID của chính tài khoản.
- `keepAlive`: ping giữ phiên hoạt động.
- `custom`: gọi API tùy biến mức thấp khi thư viện chưa có wrapper.

## B. Bạn bè, tìm kiếm người dùng, quan hệ

- `acceptFriendRequest`: chấp nhận lời mời kết bạn.
- `rejectFriendRequest`: từ chối lời mời kết bạn.
- `sendFriendRequest`: gửi lời mời kết bạn.
- `undoFriendRequest`: thu hồi lời mời kết bạn đã gửi.
- `getFriendRequestStatus`: xem trạng thái lời mời kết bạn.
- `getSentFriendRequest`: lấy danh sách lời mời đã gửi.
- `getAllFriends`: lấy toàn bộ bạn bè.
- `removeFriend`: xóa bạn.
- `changeFriendAlias`: đổi biệt danh bạn bè.
- `removeFriendAlias`: xóa biệt danh bạn bè.
- `getAliasList`: lấy danh sách alias đã đặt.
- `findUser`: tìm người dùng.
- `findUserByUsername`: tìm người dùng theo username.
- `getUserInfo`: lấy thông tin chi tiết người dùng.
- `getMultiUsersByPhones`: tra nhiều người dùng theo danh sách số điện thoại.
- `lastOnline`: lấy trạng thái online gần nhất của người dùng.
- `getFriendOnlines`: lấy danh sách bạn bè đang online/offline.
- `getFriendRecommendations`: lấy gợi ý kết bạn.
- `getRelatedFriendGroup`: lấy nhóm bạn bè liên quan/phân loại.
- `getCloseFriends`: lấy danh sách bạn bè thân thiết.
- `blockUser`: chặn người dùng.
- `unblockUser`: bỏ chặn người dùng.
- `blockViewFeed`: chặn xem nhật ký/bảng tin.

## C. Nhóm chat

- `createGroup`: tạo nhóm.
- `disperseGroup`: giải tán nhóm.
- `leaveGroup`: rời nhóm.
- `addUserToGroup`: thêm thành viên vào nhóm.
- `removeUserFromGroup`: xóa thành viên khỏi nhóm.
- `addGroupDeputy`: thêm phó nhóm.
- `removeGroupDeputy`: gỡ phó nhóm.
- `changeGroupOwner`: chuyển quyền trưởng nhóm.
- `changeGroupName`: đổi tên nhóm.
- `changeGroupAvatar`: đổi ảnh đại diện nhóm.
- `getAllGroups`: lấy toàn bộ nhóm.
- `getGroupInfo`: lấy thông tin nhóm.
- `getGroupMembersInfo`: lấy thông tin thành viên nhóm.
- `getPendingGroupMembers`: lấy danh sách chờ duyệt vào nhóm.
- `reviewPendingMemberRequest`: duyệt/từ chối yêu cầu vào nhóm.
- `inviteUserToGroups`: mời người dùng vào nhiều nhóm.
- `joinGroupLink`: tham gia nhóm qua link.
- `enableGroupLink`: bật link mời nhóm.
- `disableGroupLink`: tắt link mời nhóm.
- `getGroupLinkInfo`: lấy thông tin link nhóm.
- `getGroupLinkDetail`: lấy chi tiết link nhóm.
- `joinGroupInviteBox`: tham gia từ hộp thư mời nhóm.
- `getGroupInviteBoxInfo`: xem thông tin hộp thư mời nhóm.
- `getGroupInviteBoxList`: xem danh sách thư mời nhóm.
- `deleteGroupInviteBox`: xóa thư mời nhóm.
- `getGroupChatHistory`: lấy lịch sử chat của nhóm.
- `upgradeGroupToCommunity`: nâng cấp nhóm thành community.
- `updateGroupSettings`: cập nhật cài đặt nhóm.
- `getGroupBlockedMember`: lấy danh sách bị chặn trong nhóm.
- `addGroupBlockedMember`: thêm người bị chặn trong nhóm.
- `removeGroupBlockedMember`: bỏ chặn thành viên trong nhóm.

## D. Tin nhắn, tương tác hội thoại

- `sendMessage`: gửi tin nhắn văn bản/đính kèm cơ bản.
- `sendLink`: gửi tin nhắn dạng liên kết.
- `sendCard`: gửi card người dùng/nhóm.
- `sendBankCard`: gửi card ngân hàng.
- `sendSticker`: gửi sticker.
- `sendVideo`: gửi video.
- `sendVoice`: gửi voice.
- `forwardMessage`: chuyển tiếp tin nhắn.
- `deleteMessage`: xóa tin nhắn.
- `undo`: thu hồi (undo) tin đã gửi.
- `addReaction`: thả reaction vào tin nhắn.
- `sendTypingEvent`: gửi trạng thái “đang nhập”.
- `sendSeenEvent`: gửi trạng thái “đã xem”.
- `sendDeliveredEvent`: gửi trạng thái “đã nhận”.
- `sendReport`: báo cáo nội dung/tin nhắn.
- `addUnreadMark`: đánh dấu chưa đọc.
- `removeUnreadMark`: bỏ đánh dấu chưa đọc.
- `getUnreadMark`: lấy dữ liệu chưa đọc.
- `parseLink`: phân tích metadata từ link.

## E. Hội thoại, ghim, ẩn, mute, lưu trữ

- `setMute`: bật/tắt mute hội thoại.
- `getMute`: lấy trạng thái mute.
- `setPinnedConversations`: ghim hội thoại.
- `getPinConversations`: lấy danh sách hội thoại ghim.
- `setHiddenConversations`: ẩn hội thoại.
- `getHiddenConversations`: lấy danh sách hội thoại ẩn.
- `updateHiddenConversPin`: cập nhật PIN cho hội thoại ẩn.
- `resetHiddenConversPin`: reset PIN hội thoại ẩn.
- `updateArchivedChatList`: cập nhật trạng thái lưu trữ hội thoại.
- `getArchivedChatList`: lấy danh sách hội thoại đã lưu trữ.
- `deleteChat`: xóa cuộc trò chuyện.
- `getAutoDeleteChat`: lấy cấu hình tự xóa chat.
- `updateAutoDeleteChat`: cập nhật cấu hình tự xóa chat.

## F. Ghi chú, nhắc việc, bình chọn

- `createNote`: tạo ghi chú trong hội thoại/nhóm.
- `editNote`: sửa ghi chú.
- `createReminder`: tạo nhắc việc.
- `editReminder`: sửa nhắc việc.
- `getReminder`: lấy chi tiết nhắc việc.
- `getListReminder`: lấy danh sách nhắc việc.
- `getReminderResponses`: lấy phản hồi nhắc việc.
- `removeReminder`: xóa nhắc việc.
- `createPoll`: tạo bình chọn.
- `addPollOptions`: thêm lựa chọn vào bình chọn.
- `getPollDetail`: lấy chi tiết bình chọn.
- `votePoll`: bỏ phiếu.
- `lockPoll`: khóa bình chọn.
- `sharePoll`: chia sẻ bình chọn.

## G. Avatar, ảnh, file, sticker

- `uploadAttachment`: upload file/ảnh/video để gửi tin.
- `uploadProductPhoto`: upload ảnh sản phẩm.
- `getAvatarList`: lấy danh sách avatar.
- `reuseAvatar`: dùng lại avatar cũ.
- `deleteAvatar`: xóa avatar.
- `changeAccountAvatar`: đổi avatar tài khoản.
- `getAvatarUrlProfile`: lấy URL avatar profile.
- `getFullAvatar`: lấy avatar kích thước lớn.
- `getQR`: lấy mã QR tài khoản.
- `getStickers`: lấy danh sách sticker.
- `getStickersDetail`: lấy chi tiết sticker.
- `getStickerCategoryDetail`: lấy chi tiết nhóm sticker.
- `searchSticker`: tìm sticker.

## H. Hồ sơ, cài đặt, ngôn ngữ

- `updateProfile`: cập nhật thông tin hồ sơ.
- `updateProfileBio`: cập nhật tiểu sử (bio).
- `getSettings`: lấy cài đặt tài khoản.
- `updateSettings`: cập nhật cài đặt tài khoản.
- `updateLang`: đổi ngôn ngữ.
- `updateActiveStatus`: cập nhật trạng thái hoạt động.
- `getBizAccount`: lấy thông tin tài khoản business.
- `getListBoard`: lấy danh sách board/bài liên quan tài khoản.
- `getFriendBoardList`: lấy board của bạn bè.
- `getLabels`: lấy danh sách nhãn.
- `updateLabels`: cập nhật nhãn.

## I. Catalog, sản phẩm, quick message, auto reply

- `createCatalog`: tạo catalog.
- `getCatalogList`: lấy danh sách catalog.
- `updateCatalog`: cập nhật catalog.
- `deleteCatalog`: xóa catalog.
- `createProductCatalog`: tạo sản phẩm trong catalog.
- `getProductCatalogList`: lấy danh sách sản phẩm catalog.
- `updateProductCatalog`: cập nhật sản phẩm catalog.
- `deleteProductCatalog`: xóa sản phẩm catalog.
- `createAutoReply`: tạo mẫu trả lời tự động.
- `getAutoReplyList`: lấy danh sách mẫu trả lời tự động.
- `updateAutoReply`: sửa mẫu trả lời tự động.
- `deleteAutoReply`: xóa mẫu trả lời tự động.
- `addQuickMessage`: thêm quick message.
- `getQuickMessageList`: lấy danh sách quick message.
- `updateQuickMessage`: sửa quick message.
- `removeQuickMessage`: xóa quick message.

---

## 4) Hướng dẫn áp dụng thực tế

1. **Dùng `loginQR` cho lần đầu**, lưu `cookie + imei + userAgent` để lần sau gọi `login(credentials)`.
2. **Trước khi gửi tin**, luôn xác định đúng `threadId` và `threadType` (user/group).
3. **Luồng chat realtime**: bật `listener.start(...)` và xử lý event `message`.
4. **Media/file**: upload trước (`uploadAttachment`) rồi gửi qua `sendMessage`/`sendVideo`/`sendVoice`.
5. **Nhóm API theo chức năng** để dễ bảo trì: bạn bè, nhóm, tin nhắn, nhắc việc, cài đặt...
6. **Xử lý lỗi và retry** vì đây là API không chính thức, có thể thay đổi theo Zalo Web.

## 6) Hướng dẫn sử dụng tính năng gửi tin

- `/menu` hoặc `/help`: mở menu lệnh chính, kèm trạng thái phiên và thông tin bot.
- Sau khi `/login` thành công, bot sẽ tự gửi menu + status/info tóm tắt để bạn vào luồng nhanh.
- `/friends` hoặc nút **Friend List**: mở một Topic "Friend List" trong Forum Telegram. Dùng các nút để duyệt và chọn bạn bè.
- `/friends <từ_khoá>`: tìm bạn gần đúng theo tên/username/số điện thoại/userId ngay trong Friend List để mở inbox nhanh.
- `/friend <từ_khoá>`: tìm bạn nhanh theo tên/số điện thoại/userId. Ví dụ: `/friend vi`.
- Mở topic riêng cho một bạn bè: nhấn tên bạn trong Friend List → bot sẽ tạo (hoặc mở) một Topic riêng cho bạn đó. Gõ hoặc gửi file trong Topic đó để gửi trực tiếp sang Zalo người bạn đã chọn.
- Gửi tin trực tiếp tới người bất kỳ: nếu bạn đã nhận tin từ người đó trước đó trong Inbox topic, reply vào tin nhắn Zalo trong Inbox với `/bind [tên_topic]` để tách thành Topic riêng; từ Topic đó gửi tin sẽ chuyển thẳng sang Zalo.
- Trong topic nhóm hoặc topic direct đã được relay, `/bind [tên_topic]` sẽ chuyển group hiện tại vào topic chung cùng tên mới, tạo topic đó nếu chưa có, rồi xoá topic cũ sau khi bind xong.
- `/filter` (hoặc `/filter name`): rà soát và dọn mapping topic trùng lặp (duplicate) trong trạng thái relay. Dùng `name` khi muốn gom theo tên topic.
- Gửi media từ Telegram sang Zalo: gửi ảnh/video/file vào Topic, bot sẽ tải xuống và gửi sang Zalo (lưu ý giới hạn 20MB khi tải từ Telegram).
- Nhận tin tự gửi từ Zalo: bot sẽ hiển thị cả tin bạn gửi từ thiết bị khác. Để tránh vòng lặp (bot gửi → Zalo → bot), bot chỉ lọc những echo rất gần từ Telegram->Zalo, còn self message hợp lệ từ máy khác vẫn được relay.

Ví dụ nhanh:

1. Gõ `/friends` → mở Friend List.
2. Gõ `/friends vi` → lọc gần đúng danh sách bạn có chữ "vi" và chọn nhanh để inbox.
3. Chọn một bạn → bot tạo Topic "Friend: <Tên>".
4. Gõ tin trong Topic đó → tin sẽ được gửi sang Zalo cho bạn ấy.
5. Hoặc gõ `/friend vi` để lọc nhanh danh sách bạn có chữ "vi" rồi chọn.
6. Khi có nhiều topic trùng, gõ `/filter` để dọn duplicate mapping.
7. Trong topic nhóm, gõ `/bind perfume_group` để đổi tên topic hiện tại theo nhóm sale của bạn.


---

## 5) Lưu ý an toàn

- Không hard-code cookie/credential trong mã nguồn.
- Dùng biến môi trường + kho bí mật (Secrets Manager).
- Thêm cơ chế hết hạn phiên và đăng nhập lại tự động.
- Tôn trọng điều khoản sử dụng và tự chịu trách nhiệm khi vận hành.
