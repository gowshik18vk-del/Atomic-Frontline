import { handleClashAiConverse } from '../_lib/clashAi.js';

export default async function handler(req, res) {
  return handleClashAiConverse(req, res);
}
