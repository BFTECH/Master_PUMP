import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../../shared/logger';

interface TreeNode {
  split_feature?: string;
  threshold?: number;
  left_child?: TreeNode;
  right_child?: TreeNode;
  leaf_value?: number;
}

interface TreeModel {
  base_score: number;
  trees: TreeNode[];
}

export class ONNXInferenceEngine {
  private static modelA: TreeModel | null = null;
  private static modelB: TreeModel | null = null;
  private static modelBLow: TreeModel | null = null;
  private static modelBHigh: TreeModel | null = null;
  private static modelC: TreeModel | null = null;
  private static intervalStarted = false;
  private static isLoadingFromDb = false;

  public static initialize() {
    const modelsDir = path.join(__dirname, 'models');
    
    const loadModel = (filename: string): TreeModel | null => {
      const fullPath = path.join(modelsDir, filename);
      if (!fs.existsSync(fullPath)) {
        logger.warn(`[INFERENCE_ENGINE] Model file ${filename} not found. Creating mock.`);
        return this.createMockModel();
      }
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        return JSON.parse(raw) as TreeModel;
      } catch (err: any) {
        logger.error(`[INFERENCE_ENGINE] Failed to load model ${filename}: ${err.message}`);
        return this.createMockModel();
      }
    };

    this.modelA = loadModel('model_a_survival.json');
    this.modelB = loadModel('model_b_roi_q50.json');
    this.modelBLow = loadModel('model_b_roi_q10.json');
    this.modelBHigh = loadModel('model_b_roi_q90.json');
    this.modelC = loadModel('model_c_meta.json');
    
    logger.info('[INFERENCE_ENGINE] Tree inference models successfully loaded from local files.');

    if (!this.intervalStarted) {
      this.intervalStarted = true;
      // Trigger initial background load from DB
      this.loadFromDbAsync().catch(() => {});
      // Setup periodic refresh every 10 minutes
      setInterval(() => {
        this.loadFromDbAsync().catch(() => {});
      }, 10 * 60 * 1000);
    }
  }

  public static async loadFromDbAsync(): Promise<void> {
    if (this.isLoadingFromDb) return;
    this.isLoadingFromDb = true;
    try {
      const SystemModel = require('../../models/SystemModels').default;
      
      const loadDbModel = async (key: string): Promise<TreeModel | null> => {
        const doc = await SystemModel.findOne({ modelKey: key }).lean();
        if (doc && doc.trees && doc.trees.length > 0) {
          return {
            base_score: doc.baseScore ?? 0.0,
            trees: doc.trees as TreeNode[]
          };
        }
        return null;
      };

      const mA = await loadDbModel('model_a_survival');
      const mB = await loadDbModel('model_b_roi_q50');
      const mBLow = await loadDbModel('model_b_roi_q10');
      const mBHigh = await loadDbModel('model_b_roi_q90');
      const mC = await loadDbModel('model_c_meta');

      if (mA) this.modelA = mA;
      if (mB) this.modelB = mB;
      if (mBLow) this.modelBLow = mBLow;
      if (mBHigh) this.modelBHigh = mBHigh;
      if (mC) this.modelC = mC;

      if (mA || mB || mBLow || mBHigh || mC) {
        logger.info('[INFERENCE_ENGINE] Decision models hot-reloaded from MongoDB.');
      }
    } catch (err: any) {
      logger.error(`[INFERENCE_ENGINE] Failed to hot-reload models from MongoDB: ${err.message}`);
    } finally {
      this.isLoadingFromDb = false;
    }
  }

  private static createMockModel(): TreeModel {
    return {
      base_score: 0.0,
      trees: [
        { leaf_value: 0.5 }
      ]
    };
  }

  private static evaluateNode(node: TreeNode, features: Record<string, number>): number {
    if (node.leaf_value !== undefined) {
      return node.leaf_value;
    }
    const featVal = features[node.split_feature!] ?? 0;
    if (featVal <= node.threshold!) {
      return this.evaluateNode(node.left_child!, features);
    } else {
      return this.evaluateNode(node.right_child!, features);
    }
  }

  private static predictScore(model: TreeModel | null, features: Record<string, number>): number {
    if (!model) return 0.0;
    let score = model.base_score || 0.0;
    for (const tree of model.trees) {
      score += this.evaluateNode(tree, features);
    }
    return score;
  }

  private static sigmoid(x: number): number {
    return 1 / (1 + Math.exp(-x));
  }

  /**
   * Run multi-model inference for a token's features.
   * Returns predictions: survival probability, expected ROI (median), low/high uncertainty bounds, and meta-label execution recommendation.
   */
  public static predict(features: Record<string, number>) {
    if (!this.modelA) {
      this.initialize();
    }

    // 1. Model A: Survival probability
    const logitA = this.predictScore(this.modelA, features);
    const pSurvival = this.sigmoid(logitA);

    // 2. Model B: Expected ROI
    const expectedLogRoi = this.predictScore(this.modelB, features);
    const logRoiLow = this.predictScore(this.modelBLow, features);
    const logRoiHigh = this.predictScore(this.modelBHigh, features);

    // Reconstruct LogROI -> ROI
    const reconstructRoi = (logVal: number) => {
      const sign = logVal >= 0 ? 1 : -1;
      return sign * (Math.exp(Math.abs(logVal)) - 1);
    };

    const expectedRoi = reconstructRoi(expectedLogRoi);
    const roiLow = reconstructRoi(logRoiLow);
    const roiHigh = reconstructRoi(logRoiHigh);
    const uncertainty = Math.max(0.01, roiHigh - roiLow);

    // 3. Model C: Meta-Labeler
    const metaFeatures = {
      ...features,
      pred_survival: pSurvival,
      pred_roi: expectedLogRoi
    };
    const logitC = this.predictScore(this.modelC, metaFeatures);
    const pMeta = this.sigmoid(logitC);

    return {
      pSurvival,
      expectedRoi,
      roiLow,
      roiHigh,
      uncertainty,
      pMeta,
      execute: pMeta >= 0.5
    };
  }
}
