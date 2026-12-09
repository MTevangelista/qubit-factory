import "dotenv/config";
import { loadConfig } from "./config.js";
import { createApp, RunStore } from "./app.js";
import { findPushDenyRules } from "./preflight.js";
import { recoverRuns } from "./recovery.js";

const cfg = loadConfig();
const store = new RunStore(cfg.stateFile);
const app = createApp(cfg, undefined, store);
await app.start();
console.log(`qubit-slack-bot no ar (Socket Mode). Repo: ${cfg.repo}`);
console.log(`Usuários: ${cfg.allowedUsers.size} · canais: ${cfg.allowedChannels.size}`);
const denies = findPushDenyRules(cfg.repo);
if (denies.length) {
  console.warn(`Aviso: o projeto nega git push ao agente (${denies.join("; ")}). O bot publica a branch do job por ele; ` +
    "o push do builder pode ser negado, e o orquestrador usa `git -C <wt> push`, que essa regra não pega.");
}
const recovered = await recoverRuns(cfg.repo, app.client, () => store.list(), (id) => store.remove(id));
if (recovered) console.log(`Retomei ${recovered} thread(s) que estavam em andamento antes do restart.`);
