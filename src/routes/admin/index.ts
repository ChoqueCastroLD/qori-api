import { Elysia } from "elysia";
import { adminRaffles } from "./raffles";
import { adminBingo } from "./bingo";
import { adminWinners } from "./winners";
import { adminOutreach } from "./outreach";
import { adminUsers } from "./users";
import { adminMoney } from "./money";
import { adminAffiliates } from "./affiliates";

/** The whole admin API. Each module guards itself with `adminOnly`. */
export const admin = new Elysia({ name: "admin" })
  .use(adminRaffles).use(adminBingo).use(adminWinners).use(adminOutreach).use(adminUsers).use(adminMoney).use(adminAffiliates);
