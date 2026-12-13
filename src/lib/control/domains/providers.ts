import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  addProviderModels,
  createProvider,
  deleteProvider,
  deleteProviderModel,
  ProviderModelError,
  setProviderModels,
  updateProvider,
  updateProviderModel,
} from "@/lib/agents/provider-mutations";
import {
  defaultProviderModel,
  MODEL_CAPABILITIES,
  MODEL_INPUT_MODALITIES,
  MODEL_PRIMARY_TYPES,
  type ProviderModelValues,
} from "@/lib/agents/model-catalog";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdSchema,
} from "../types";

const ProviderIdInput = z.object({ providerId: IdSchema }).strict();

const CreateProviderInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    format: z.string().trim().min(1).max(64),
    baseUrl: z.string().trim().url().max(2_000),
    apiKey: z.string().min(1).max(4_096),
    models: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  })
  .strict();

const UpdateProviderInput = z
  .object({
    providerId: IdSchema,
    name: z.string().trim().min(1).max(80).optional(),
    format: z.string().trim().min(1).max(64).optional(),
    baseUrl: z.string().trim().url().max(2_000).optional(),
    apiKey: z.string().min(1).max(4_096).optional(),
  })
  .strict();

const ProviderModelInput = z
  .object({
    modelId: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(200).optional(),
    group: z.string().trim().max(120).nullable().optional(),
    primaryType: z.enum(MODEL_PRIMARY_TYPES).optional(),
    capabilities: z.array(z.enum(MODEL_CAPABILITIES)).optional(),
    inputModalities: z.array(z.enum(MODEL_INPUT_MODALITIES)).optional(),
    contextWindow: z.number().int().positive().nullable().optional(),
    maxInputTokens: z.number().int().positive().nullable().optional(),
    maxOutputTokens: z.number().int().positive().nullable().optional(),
  })
  .strict();

const AddProviderModelsInput = z
  .object({
    providerId: IdSchema,
    models: z.array(ProviderModelInput).min(1).max(100),
  })
  .strict();

const UpdateProviderModelInput = ProviderModelInput.extend({
  providerId: IdSchema,
}).strict();

const DeleteProviderModelInput = z
  .object({
    providerId: IdSchema,
    modelId: z.string().trim().min(1).max(200),
  })
  .strict();

const SetProviderModelsInput = z
  .object({
    providerId: IdSchema,
    models: z.array(z.string().trim().min(1).max(200)).max(1000),
  })
  .strict();

function toModelValues(
  input: z.infer<typeof ProviderModelInput>,
): ProviderModelValues {
  const base = defaultProviderModel(input.modelId);
  return {
    ...base,
    name: input.name ?? base.name,
    group: input.group ?? base.group,
    primaryType: input.primaryType ?? base.primaryType,
    capabilities: input.capabilities ?? base.capabilities,
    inputModalities: input.inputModalities ?? base.inputModalities,
    contextWindow:
      input.contextWindow !== undefined
        ? input.contextWindow
        : base.contextWindow,
    maxInputTokens:
      input.maxInputTokens !== undefined
        ? input.maxInputTokens
        : base.maxInputTokens,
    maxOutputTokens:
      input.maxOutputTokens !== undefined
        ? input.maxOutputTokens
        : base.maxOutputTokens,
  };
}

function toSafeProvider(row: {
  id: string;
  name: string;
  format: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  modelsFetchedAt: Date | null;
  createdAt: Date;
  modelRecords?: Array<{
    modelId: string;
    name: string;
    group: string | null;
    primaryType: string;
    source: string;
    capabilities: string[];
    inputModalities: string[];
    contextWindow: number | null;
    maxInputTokens: number | null;
    maxOutputTokens: number | null;
  }>;
}) {
  return {
    id: row.id,
    name: row.name,
    format: row.format,
    baseUrl: row.baseUrl,
    hasApiKey: Boolean(row.apiKey),
    models: row.models,
    modelsFetchedAt: row.modelsFetchedAt,
    createdAt: row.createdAt,
    ...(row.modelRecords ? { providerModels: row.modelRecords } : {}),
  };
}

function mapProviderError(error: unknown): never {
  if (error instanceof ProviderModelError) {
    throw new ControlError("provider_model_error", error.message, 400);
  }
  throw error;
}

export const providerOperations = [
  defineControlOperation({
    name: "providers.list",
    domain: "providers",
    description:
      "List model providers in this workspace without ever exposing API keys.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const rows = await db.modelProvider.findMany({
        where: { workspace: workspaceScopeWhere(scope) },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          format: true,
          baseUrl: true,
          apiKey: true,
          models: true,
          modelsFetchedAt: true,
          createdAt: true,
        },
      });
      return { providers: rows.map(toSafeProvider) };
    },
  }),

  defineControlOperation({
    name: "providers.get",
    domain: "providers",
    description:
      "Get one model provider and its detailed model catalog. API keys are never returned.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: ProviderIdInput,
    async execute({ scope }, input) {
      const row = await db.modelProvider.findFirst({
        where: {
          id: input.providerId,
          workspace: workspaceScopeWhere(scope),
        },
        select: {
          id: true,
          name: true,
          format: true,
          baseUrl: true,
          apiKey: true,
          models: true,
          modelsFetchedAt: true,
          createdAt: true,
          modelRecords: {
            orderBy: { createdAt: "asc" },
            select: {
              modelId: true,
              name: true,
              group: true,
              primaryType: true,
              source: true,
              capabilities: true,
              inputModalities: true,
              contextWindow: true,
              maxInputTokens: true,
              maxOutputTokens: true,
            },
          },
        },
      });
      if (!row) {
        throw new ControlError("not_found", "Model provider not found.", 404);
      }
      return { provider: toSafeProvider(row) };
    },
  }),

  defineControlOperation({
    name: "providers.create",
    domain: "providers",
    description:
      "Create a new model provider (API key is never returned) and optionally seed its model list.",
    capability: "resources",
    allowInternalAgent: true,
    schema: CreateProviderInput,
    async execute({ scope }, input) {
      const created = await createProvider(scope, {
        name: input.name,
        format: input.format,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
      });
      if (input.models?.length) {
        await setProviderModels(scope.id, created.id, input.models);
      }
      const reloaded = await db.modelProvider.findUniqueOrThrow({
        where: { id: created.id },
        select: {
          id: true,
          name: true,
          format: true,
          baseUrl: true,
          apiKey: true,
          models: true,
          modelsFetchedAt: true,
          createdAt: true,
        },
      });
      return { created: true, provider: toSafeProvider(reloaded) };
    },
  }),

  defineControlOperation({
    name: "providers.update",
    domain: "providers",
    description: "Update a model provider's name, format, baseUrl, or API key.",
    capability: "resources",
    allowInternalAgent: true,
    schema: UpdateProviderInput,
    async execute({ scope }, input) {
      const existing = await db.modelProvider.findFirst({
        where: {
          id: input.providerId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true, name: true, format: true, baseUrl: true },
      });
      if (!existing) {
        throw new ControlError("not_found", "Model provider not found.", 404);
      }
      await updateProvider(scope, existing.id, {
        name: input.name ?? existing.name,
        format: input.format ?? existing.format,
        baseUrl: input.baseUrl ?? existing.baseUrl,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      });
      const reloaded = await db.modelProvider.findUniqueOrThrow({
        where: { id: existing.id },
        select: {
          id: true,
          name: true,
          format: true,
          baseUrl: true,
          apiKey: true,
          models: true,
          modelsFetchedAt: true,
          createdAt: true,
        },
      });
      return { updated: true, provider: toSafeProvider(reloaded) };
    },
  }),

  defineControlOperation({
    name: "providers.delete",
    domain: "providers",
    description: "Delete a model provider and clear references to it.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: ProviderIdInput,
    async execute({ scope }, input) {
      const existing = await db.modelProvider.findFirst({
        where: {
          id: input.providerId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true },
      });
      if (!existing) {
        throw new ControlError("not_found", "Model provider not found.", 404);
      }
      await deleteProvider(scope, existing.id);
      return { deleted: true, providerId: existing.id };
    },
  }),

  defineControlOperation({
    name: "providers.models.set",
    domain: "providers",
    description: "Replace the remote model ID list on a provider.",
    capability: "resources",
    allowInternalAgent: true,
    schema: SetProviderModelsInput,
    async execute({ scope }, input) {
      await setProviderModels(scope.id, input.providerId, input.models);
      return {
        ok: true,
        providerId: input.providerId,
        count: input.models.length,
      };
    },
  }),

  defineControlOperation({
    name: "providers.models.add",
    domain: "providers",
    description:
      "Add one or more manual model entries with metadata to a provider.",
    capability: "resources",
    allowInternalAgent: true,
    schema: AddProviderModelsInput,
    async execute({ scope }, input) {
      try {
        await addProviderModels(
          scope.id,
          input.providerId,
          input.models.map(toModelValues),
        );
        return {
          added: true,
          providerId: input.providerId,
          modelIds: input.models.map((m) => m.modelId),
        };
      } catch (error) {
        mapProviderError(error);
      }
    },
  }),

  defineControlOperation({
    name: "providers.models.update",
    domain: "providers",
    description: "Update metadata of an existing model on a provider.",
    capability: "resources",
    allowInternalAgent: true,
    schema: UpdateProviderModelInput,
    async execute({ scope }, input) {
      try {
        const { providerId, ...rest } = input;
        await updateProviderModel(scope.id, providerId, toModelValues(rest));
        return { updated: true, providerId, modelId: input.modelId };
      } catch (error) {
        mapProviderError(error);
      }
    },
  }),

  defineControlOperation({
    name: "providers.models.delete",
    domain: "providers",
    description: "Delete an unused model entry from a provider.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: DeleteProviderModelInput,
    async execute({ scope }, input) {
      try {
        await deleteProviderModel(scope.id, input.providerId, input.modelId);
        return {
          deleted: true,
          providerId: input.providerId,
          modelId: input.modelId,
        };
      } catch (error) {
        mapProviderError(error);
      }
    },
  }),
];
