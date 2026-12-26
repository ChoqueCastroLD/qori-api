-- Accounts linked from Capibara Traductor: who they are there and how they look.
ALTER TABLE "OAuthAccount" ADD COLUMN "handle" TEXT;
ALTER TABLE "OAuthAccount" ADD COLUMN "look" JSONB;
ALTER TABLE "OAuthAccount" ADD COLUMN "lookAt" TIMESTAMP(3);

-- Stickers in the chat.
ALTER TABLE "ChatMessage" ADD COLUMN "sticker" TEXT;
