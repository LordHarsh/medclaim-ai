import { requireAuth } from "@/lib/auth/session";
import AdminEvalClient from "./client";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Test runner - MedClaim AI",
  description: "Twelve prepared claims, run through the live pipeline and checked against what should happen.",
};

export default async function AdminEvalPage() {
  await requireAuth();
  return <AdminEvalClient />;
}
