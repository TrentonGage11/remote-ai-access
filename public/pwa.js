// This is a separate file because the Content Security Policy blocks inline scripts.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((error) => console.warn("Offline support is unavailable:", error?.message || error));
}
const offlineBanner = document.getElementById("offlineBanner");
const updateOfflineBanner = () => { if (offlineBanner) offlineBanner.hidden = navigator.onLine; };
addEventListener("online", updateOfflineBanner);
addEventListener("offline", updateOfflineBanner);
updateOfflineBanner();
