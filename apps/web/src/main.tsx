import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { router, startNotificationDelivery } from "./app/router";
import { installNotificationNavigation } from "./infrastructure/notifications/notification-navigation";

const rootElement = document.getElementById("root");

if ("serviceWorker" in navigator) {
  installNotificationNavigation(navigator.serviceWorker, url => router.navigate(url));
}

if (rootElement === null) {
  throw new Error("Root element was not found.");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

startNotificationDelivery();
