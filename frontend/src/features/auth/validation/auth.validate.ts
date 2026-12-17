import {z} from "zod";

export const loginSchema = z.object({
    email:z.email(),
    password:z.string().min(6,"password must be less than 6 characters.")
})

export type loginInput = z.infer<typeof loginSchema>;

export const passwordSchema = z.string().min(8, "Password must be at least 8 characters");

export const registerSchema = z.object({
  email: z.string().email("Invalid email"),
  password: passwordSchema,
  confirmPassword: z.string(),
  firstName: z.string().min(1, "First name is required"),
  lastName: z.string().min(1, "Last name is required"),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

export type registerInput = z.infer<typeof registerSchema>;

export const forgotPasswordSchema = z.object({
  email: z.string().email("Enter a valid email address"),
});

export type forgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

export const resetPasswordFormSchema = z.object({
  password: passwordSchema,
  confirmPassword: z.string(),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

export type resetPasswordFormInput = z.infer<typeof resetPasswordFormSchema>;