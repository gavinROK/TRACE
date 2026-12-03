import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    // Next.js 16.5 appends "upgrade reminders" for coding agents to AGENTS.md whenever the
    // development server starts, telling them to act on what the CLI prints. Nothing writes
    // instructions for agents into this repository on its own: upgrades are decided by a person,
    // from the changelog and `npm audit`.
    agentUpgrade: false,
  },
};

export default nextConfig;
