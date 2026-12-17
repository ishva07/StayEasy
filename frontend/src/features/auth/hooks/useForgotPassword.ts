import axios from "axios";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { authService } from "../services/auth.service";

export function useForgotPassword() {
  const mutation = useMutation({
    mutationFn: authService.forgotPasswordApi,
    onError: (error: unknown) => {
      const message = axios.isAxiosError<{ message?: string }>(error)
        ? error.response?.data?.message
        : undefined;
      toast.error(message || "Unable to request a password reset right now.");
    },
  });

  return {
    requestReset: mutation.mutate,
    isPending: mutation.isPending,
  };
}
