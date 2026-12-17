import axios from "axios";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { authService } from "../services/auth.service";

export function useResetPassword() {
  const mutation = useMutation({
    mutationFn: authService.resetPasswordApi,
    onError: (error: unknown) => {
      const message = axios.isAxiosError<{ message?: string }>(error)
        ? error.response?.data?.message
        : undefined;
      toast.error(message || "Unable to reset your password right now.");
    },
  });

  return {
    resetPassword: mutation.mutate,
    isPending: mutation.isPending,
  };
}
