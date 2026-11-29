import { Router } from "express";
import credentialsRoutes from "./credentials.js";
import profilesRoutes from "./profiles.js";
import interestsRoutes from "./interests.js";
import accountsRoutes from "./accounts.js";
import resetPasswordsRoutes from "./resetPwd.js";
import validationRoutes from "./validations.js";
import transactionsRoutes from "./transactions.js";
import astrologyRoutes from "./astrology.js";
import socialRoutes from "./social.js";
import brokerRoutes from "./broker.js";
import manageRoutes from "./manage.js";
import abandonedRoutes from "./abandoned.js";
import adSpendRoutes from "./adSpend.js";
import referralRoutes from "./referrals.js";
import backupRoutes from "./backups.js";
import opsRoutes from "./ops.js";
import membershipRoutes from "./membership.js";
import pnlRoutes from "./pnl.js";

const router = Router();

router.use(credentialsRoutes);

router.use(profilesRoutes);

router.use(interestsRoutes);

router.use(accountsRoutes);

router.use(resetPasswordsRoutes);

router.use(validationRoutes);

router.use(transactionsRoutes);

router.use(astrologyRoutes);

router.use(socialRoutes);

router.use(brokerRoutes);

router.use(referralRoutes);

router.use(membershipRoutes);

// Admin panel + broker dashboard (all under /manage).
router.use(abandonedRoutes);
router.use(adSpendRoutes);
router.use(pnlRoutes);
router.use(backupRoutes);
// Ops agent: admin Ops tab + the 15-minute tick.
router.use(opsRoutes);
router.use(manageRoutes);

export default router;
