-- New role "office_girl": takes the employees' attendance (Quick Team Logger) and nothing else.
-- An enum value has to be committed before it can be used, so it is its own migration.
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'office_girl';
