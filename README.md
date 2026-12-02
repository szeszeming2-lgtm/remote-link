# Remote Link

Link your devices once, then use one to control another. It runs in the browser on computers, phones and tablets, and works in full screen.

## What it does

- **Finds devices on your Wi-Fi by itself.** Open Remote Link on two devices and they show up under "Nearby". Tap **Link** on one, then **Link** on the other. Both screens show the same 4-digit code so you know it's the right device.
- **Link once, stay linked.** Linked devices reconnect by themselves whenever Remote Link is open on both. Link as many devices as you like.
- **Any network:** use **Show my code** on one device and **Type a code** on the other, or send an invite link.
- **Remote:** open another device's **Screen**, make it full screen, and show photos, videos, music, YouTube or a big message there. Then play, pause, skip, change the volume, go to the next photo, or point at things with your finger.
- **Watch:** see another device's screen or camera live, on one device or several at once. Everyone watching can point, and everyone sees the pointers.
- **Send:** files and notes go straight from one device to another.
- **Full screen:** link requests, share requests and pointers still show up while a device is in full screen.
- **Works offline** once opened (the app itself; connecting devices needs internet).

## What a web page can't do

Browsers don't let a website move the real mouse or type into other apps on another device, so the remote controls what's on Remote Link's own Screen, not the whole computer. Browsers also pause pages in the background, so keep Remote Link open on the device you want to control. Screens can be shared from computer browsers; iPhones and iPads can share their camera.

On iPhone and iPad, use **Share → Add to Home Screen**. Safari can clear data for websites you haven't opened in 7 days, but it keeps data for Home Screen apps.

## Privacy

Devices talk to each other directly over WebRTC, which is encrypted. The free [PeerJS](https://peerjs.com) meeting server only passes the short notes devices need to find each other. To find devices on the same Wi-Fi, each device looks up its public internet address (api.ipify.org) and turns it into a scrambled meeting-spot name. Linked devices share a random secret key and prove they hold it every time they reconnect. There are no accounts, and everything is stored only in your browser.

## Development

Plain ES modules with no build step. Serve this folder with any static web server and open it on `localhost` (or https). Before publishing a change, bump the `VERSION` in `sw.js` (and `js/version.js`) so installed copies update.
