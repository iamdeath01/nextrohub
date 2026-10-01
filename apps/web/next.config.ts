import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: process.env.P2PLAY_STATIC_EXPORT === "true" ? "export" : undefined,
};

export default nextConfig;
