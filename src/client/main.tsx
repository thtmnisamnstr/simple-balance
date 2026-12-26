// First, before anything that could build a Zod schema. `zod-jitless.ts` says
// why the position is the fix and a call in this file's body is not.
import "./zod-jitless.js";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.js";
import { ErrorBoundary } from "./error-boundary.js";
import { createQueryClient } from "./query-client.js";
import { BrowserRouter } from "./router.js";
import "./styles.css";

const queryClient = createQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
