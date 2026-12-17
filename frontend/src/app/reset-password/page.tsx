"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ResetPasswordForm } from "@/features/auth/components/ResetPasswordForm";

function ResetPasswordPageContent() {
  const searchParams = useSearchParams();
  return <ResetPasswordForm token={searchParams.get("token") ?? ""} />;
}

export default function ResetPasswordPage() {
  return (
    <main className="theme-client flex min-h-screen items-center justify-center bg-muted/40">
      <Suspense
        fallback={<div className="text-sm text-muted-foreground">Loading...</div>}
      >
        <ResetPasswordPageContent />
      </Suspense>
    </main>
  );
}
