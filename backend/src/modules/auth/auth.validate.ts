import z from "zod";

export const passwordSchema = z
    .string()
    .min(8, "Password should be of minimum 8 characters.");

export const registerSchema = z.object({
    body: z.object({
        email: z.string().email(),
        password: passwordSchema,
        firstName: z.string().min(1, "First name is required"),
        lastName: z.string().min(1, "Last name is required"),
    })
})

export const forgotPasswordSchema = z.object({
    body: z.object({
        email: z.string().email(),
    }),
});

export const resetPasswordSchema = z.object({
    body: z.object({
        token: z.string().min(1),
        newPassword: passwordSchema,
    }),
});

export const loginSchema = z.object({
    body:z.object({
        email:z.string().email(),
        password:z.string().min(6, "Password should be of minimum 6 characters."),
    })
})