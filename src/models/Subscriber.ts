import mongoose, { Schema, Document } from 'mongoose';

export type SubscriberStatus =
  | 'pending'
  | 'trial'
  | 'grace_period'
  | 'active'
  | 'kicked'
  | 'expired';

export interface ISubscriber extends Document {
  telegramId: number;
  username?: string;
  firstName?: string;
  status: SubscriberStatus;
  tier?: 'PRO' | 'ELITE';

  trialStartedAt?: Date;
  trialEndsAt?: Date;

  gracePeriodStartedAt?: Date;
  gracePeriodEndsAt?: Date;

  subscriptionStartedAt?: Date;
  subscriptionExpiresAt?: Date;

  joinedGroupAt?: Date;
  lastInviteLink?: string;

  gracePeriodNotified: boolean;
  expirationNotified: boolean;
  kickedNotified: boolean;

  trialReminders: {
    reminder6hSent: boolean;
    reminder1hSent: boolean;
    reminder30mSent: boolean;
  };
  renewalReminderSent: boolean;

  createdAt: Date;
  updatedAt: Date;
}

const SubscriberSchema = new Schema<ISubscriber>(
  {
    telegramId: { type: Number, required: true, unique: true, index: true },
    username: { type: String },
    firstName: { type: String },
    status: {
      type: String,
      enum: ['pending', 'trial', 'grace_period', 'active', 'kicked', 'expired'],
      default: 'pending',
      index: true,
    },
    tier: {
      type: String,
      enum: ['PRO', 'ELITE'],
      default: 'PRO',
    },

    trialStartedAt: { type: Date },
    trialEndsAt: { type: Date, index: true },

    gracePeriodStartedAt: { type: Date },
    gracePeriodEndsAt: { type: Date, index: true },

    subscriptionStartedAt: { type: Date },
    subscriptionExpiresAt: { type: Date, index: true },

    joinedGroupAt: { type: Date },
    lastInviteLink: { type: String },

    gracePeriodNotified: { type: Boolean, default: false },
    expirationNotified: { type: Boolean, default: false },
    kickedNotified: { type: Boolean, default: false },

    trialReminders: {
      reminder6hSent: { type: Boolean, default: false },
      reminder1hSent: { type: Boolean, default: false },
      reminder30mSent: { type: Boolean, default: false },
    },
    renewalReminderSent: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Índices compuestos para consultas rápidas del ciclo de vida del Cron
SubscriberSchema.index({ status: 1, trialEndsAt: 1 });
SubscriberSchema.index({ status: 1, gracePeriodEndsAt: 1 });
SubscriberSchema.index({ status: 1, subscriptionExpiresAt: 1 });

export default mongoose.models.Subscriber || mongoose.model<ISubscriber>('Subscriber', SubscriberSchema);
