import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "./compat/flex-gap-fallback.css";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyFlexGapFallbackClass } from "./compat/flexGapFallback";

applyFlexGapFallbackClass();

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <MantineProvider defaultColorScheme="dark">
        <Notifications position="bottom-right" />
        <App />
      </MantineProvider>
    </StrictMode>,
  );
}
