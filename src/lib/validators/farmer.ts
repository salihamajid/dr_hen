import { z } from "zod";
import { normalizePhone } from "@/lib/auth/phone";

export const phoneSchema = z
  .string()
  .trim()
  .refine((v) => normalizePhone(v) !== null, {
    message: "Enter a valid phone number, e.g. 0300 1234567 or +92 300 1234567",
  })
  .transform((v) => normalizePhone(v) as string);

export const farmerInputSchema = z.object({
  name: z.string().min(1),
  location: z.string().min(1),
  whatsappNumber: phoneSchema,
  flockSize: z.coerce.number().int().positive(),
  numberOfSheds: z.coerce.number().int().positive(),
  flockAgeWeeks: z.coerce.number().int().nonnegative(),
  breed: z.string().min(1),
  status: z.enum(["HEALTHY", "AT_RISK", "UNDER_TREATMENT", "ESCALATED"]).optional(),
});

export type FarmerInput = z.infer<typeof farmerInputSchema>;

export const dailyReportInputSchema = z.object({
  farmerId: z.string().min(1),
  flockId: z.string().optional(),
  fcr: z.coerce.number().optional(),
  avgWeightGrams: z.coerce.number().optional(),
  mortalityCount: z.coerce.number().int().nonnegative().default(0),
  notes: z.string().optional(),
});
