import { Injectable, Logger } from '@nestjs/common';

export type SignalSeverity = 'positive' | 'neutral' | 'attention';

export interface QualitySignal {
  type: string;
  message: string;
  severity: SignalSeverity;
}

export interface MeetingQualityResult {
  score: 'productive' | 'moderate' | 'needs-attention';
  signals: QualitySignal[];
  metrics: {
    durationMinutes: number;
    decisionCount: number;
    topicCount: number;
    actionItemCount: number;
    decisionsPerHour: number;
  };
}

interface QualityInput {
  durationMinutes: number;
  decisionCount: number;
  topicCount: number;
  actionItemCount: number;
  participantCount: number;
  hasRecurringUnresolved: boolean;
}

@Injectable()
export class QualityAnalyzerService {
  private readonly logger = new Logger(QualityAnalyzerService.name);

  analyze(input: QualityInput): MeetingQualityResult {
    const signals: QualitySignal[] = [];
    const decisionsPerHour =
      input.durationMinutes > 0
        ? (input.decisionCount / input.durationMinutes) * 60
        : 0;

    // Decision density
    if (input.decisionCount === 0 && input.durationMinutes > 15) {
      signals.push({
        type: 'no-decisions',
        message:
          'No decisions recorded — consider a follow-up with a clear agenda',
        severity: 'attention',
      });
    } else if (decisionsPerHour >= 3) {
      signals.push({
        type: 'high-decision-density',
        message: `${input.decisionCount} decision${input.decisionCount > 1 ? 's' : ''} in ${input.durationMinutes} min — productive session`,
        severity: 'positive',
      });
    }

    // Duration vs output
    if (
      input.durationMinutes > 45 &&
      input.decisionCount <= 1 &&
      input.actionItemCount <= 1
    ) {
      signals.push({
        type: 'long-low-output',
        message:
          'Long meeting with few outcomes — consider timeboxing or splitting topics',
        severity: 'attention',
      });
    }

    // Action items
    if (input.actionItemCount > 0) {
      signals.push({
        type: 'has-action-items',
        message: `${input.actionItemCount} action item${input.actionItemCount > 1 ? 's' : ''} identified`,
        severity: 'positive',
      });
    } else if (input.decisionCount > 0) {
      signals.push({
        type: 'decisions-no-actions',
        message:
          'Decisions made but no action items — consider assigning follow-ups',
        severity: 'attention',
      });
    }

    // Recurring unresolved topics
    if (input.hasRecurringUnresolved) {
      signals.push({
        type: 'recurring-unresolved',
        message:
          'Topics from previous meetings remain unresolved — consider a dedicated session',
        severity: 'attention',
      });
    }

    // Topic breadth
    if (input.topicCount > 5 && input.durationMinutes < 30) {
      signals.push({
        type: 'too-many-topics',
        message: `${input.topicCount} topics in ${input.durationMinutes} min — may benefit from narrower focus`,
        severity: 'neutral',
      });
    }

    // Determine overall score
    const attentionCount = signals.filter(
      (s) => s.severity === 'attention',
    ).length;
    const positiveCount = signals.filter(
      (s) => s.severity === 'positive',
    ).length;

    let score: MeetingQualityResult['score'];
    if (attentionCount >= 2) {
      score = 'needs-attention';
    } else if (
      positiveCount >= 2 ||
      (positiveCount >= 1 && attentionCount === 0)
    ) {
      score = 'productive';
    } else {
      score = 'moderate';
    }

    return {
      score,
      signals,
      metrics: {
        durationMinutes: input.durationMinutes,
        decisionCount: input.decisionCount,
        topicCount: input.topicCount,
        actionItemCount: input.actionItemCount,
        decisionsPerHour: Math.round(decisionsPerHour * 10) / 10,
      },
    };
  }
}
