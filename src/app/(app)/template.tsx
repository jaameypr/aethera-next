"use client";

import { motion } from "framer-motion";

/**
 * Page change = a quick cross-fade. Opacity only: navigation is a frequent
 * action, so it gets no travel or scale (HIG Motion), and nothing here can
 * disturb Reduce Motion users.
 */
export default function AppTemplate({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
    >
      {children}
    </motion.div>
  );
}
