import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = {
  target: "http://127.0.0.1:4000",
  changeOrigin: true
};

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/health": api,
      "/ready": api,
      "^/(auth|public|admin|applications|fees|payments|allocations|centres|admitcards|attendance|shifts|keys|uploads|sheets|scoring|scores|results|objections|notifications|campaigns|departments|department-notifications)":
        api
    }
  }
});
