"use client";

import Link from "next/link";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  resetPasswordFormInput,
  resetPasswordFormSchema,
} from "@/features/auth/validation/auth.validate";
import { useResetPassword } from "@/features/auth/hooks/useResetPassword";

interface ResetPasswordFormProps {
  token: string;
}

export function ResetPasswordForm({ token }: ResetPasswordFormProps) {
  const [completed, setCompleted] = useState(false);
  const { resetPassword, isPending } = useResetPassword();
  const form = useForm<resetPasswordFormInput>({
    resolver: zodResolver(resetPasswordFormSchema),
    defaultValues: { password: "", confirmPassword: "" },
  });

  const onSubmit = (data: resetPasswordFormInput) => {
    resetPassword(
      { token, newPassword: data.password },
      { onSuccess: () => setCompleted(true) },
    );
  };

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle>Reset your password</CardTitle>
        <CardDescription>Choose a new password for your account.</CardDescription>
      </CardHeader>
      <CardContent>
        {!token ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground" role="alert">
              This password reset link is invalid or expired.
            </p>
            <Link
              href="/forgot-password"
              className="block text-center text-sm text-primary hover:underline"
            >
              Request a new reset link
            </Link>
          </div>
        ) : completed ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground" role="status">
              Your password has been changed. You can now log in with your new
              password.
            </p>
            <Link
              href="/login"
              className="block text-center text-sm text-primary hover:underline"
            >
              Go to login
            </Link>
          </div>
        ) : (
          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <FormField
                control={form.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>New password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        autoComplete="new-password"
                        disabled={isPending}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="confirmPassword"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Confirm new password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        autoComplete="new-password"
                        disabled={isPending}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button type="submit" className="w-full" disabled={isPending}>
                {isPending ? "Resetting..." : "Reset password"}
              </Button>
            </form>
          </Form>
        )}
      </CardContent>
    </Card>
  );
}
