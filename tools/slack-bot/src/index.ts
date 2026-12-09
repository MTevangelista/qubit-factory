import "dotenv/config";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

const cfg = loadConfig();
const app = createApp(cfg);
await app.start();
console.log(`qubit-slack-bot no ar (Socket Mode). Repo: ${cfg.repo}`);
console.log(`Usuários: ${cfg.allowedUsers.size} · canais: ${cfg.allowedChannels.size}`);
