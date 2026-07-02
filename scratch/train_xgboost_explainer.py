import os
import pymongo
import pandas as pd
import numpy as np
import xgboost as xgb
import shap
import matplotlib
matplotlib.use('Agg') # Non-interactive backend for server environment
import matplotlib.pyplot as plt
from sklearn.metrics import roc_auc_score, average_precision_score, classification_report

def train_explainer():
    print("Connecting to MongoDB...")
    mongo_uri = os.environ.get("MONGO_URI", "mongodb://127.0.0.1:27017/master_pump")
    client = pymongo.MongoClient(mongo_uri)
    db = client["master_pump"]
    collection = db["featuresnapshots"]

    print("Fetching snapshots...")
    cursor = collection.find()
    snapshots = list(cursor)
    
    if len(snapshots) == 0:
        print("❌ Error: No snapshots found in collection featuresnapshots.")
        return

    print(f"Loaded {len(snapshots)} snapshots.")

    # Flatten features sub-document
    data = []
    for snap in snapshots:
        if 'roi24h' not in snap or snap['roi24h'] is None:
            continue # Only keep resolved snapshots
        
        row = {
            'mint': snap.get('mint'),
            'timestamp': snap.get('timestamp'),
            'roi24h': snap.get('roi24h'),
            'roi1h': snap.get('roi1h'),
            'roi6h': snap.get('roi6h'),
            'alertType': snap.get('alertType')
        }
        
        features = snap.get('features', {})
        for k, v in features.items():
            row[k] = v
            
        data.append(row)

    df = pd.DataFrame(data)
    if len(df) == 0:
        print("❌ Error: No snapshots with resolved roi24h found.")
        return

    print(f"Resolved snapshots count: {len(df)}")
    
    # Sort chronologically for temporal split
    df = df.sort_values(by='timestamp')
    
    feature_cols = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 
        'retention', 'sellPressure', 'churn', 
        'organicGrowth', 'devScore', 'smartMoneyCount'
    ]
    
    # Ensure all feature columns exist, fillna with median
    for col in feature_cols:
        if col not in df.columns:
            df[col] = 0.0
        else:
            df[col] = pd.to_numeric(df[col], errors='coerce').fillna(df[col].median() if not df[col].isna().all() else 0.0)

    X = df[feature_cols]
    
    artifacts_dir = "/root/.gemini/antigravity-ide/brain/a671c643-cc3b-48db-a011-96a97414975b"
    os.makedirs(artifacts_dir, exist_ok=True)

    # 1. MODEL A: Target (roi24h > 0)
    print("\n=======================================================")
    print("              TRAINING MODEL A (Target: ROI > 0)")
    print("=======================================================")
    y_a = (df['roi24h'] > 0).astype(int)
    run_model_pipeline(X, y_a, feature_cols, "Model_A_ROI_gt_0", os.path.join(artifacts_dir, "shap_model_a.png"))

    # 2. MODEL B: Target (roi24h >= 20)
    print("\n=======================================================")
    print("             TRAINING MODEL B (Target: ROI >= 20)")
    print("=======================================================")
    y_b = (df['roi24h'] >= 20).astype(int)
    run_model_pipeline(X, y_b, feature_cols, "Model_B_ROI_gte_20", os.path.join(artifacts_dir, "shap_model_b.png"))

    # 3. MODEL C: Multiclass Target
    # 0 = Rug (roi24h <= -80), 1 = Dead (-80 < roi24h < 0), 2 = Neutral (0 <= roi24h < 20), 3 = Winner (roi24h >= 20)
    print("\n=======================================================")
    print("            TRAINING MODEL C (Multiclass Target)")
    print("=======================================================")
    y_c = []
    for val in df['roi24h']:
        if val <= -80:
            y_c.append(0)
        elif val < 0:
            y_c.append(1)
        elif val < 20:
            y_c.append(2)
        else:
            y_c.append(3)
    y_c = np.array(y_c)
    
    run_multiclass_pipeline(X, y_c, feature_cols, "Model_C_Multiclass", os.path.join(artifacts_dir, "shap_model_c.png"))

def run_model_pipeline(X, y, feature_cols, model_name, plot_output_path):
    from sklearn.model_selection import train_test_split
    # Stratified Split to handle highly imbalanced datasets
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.20, stratify=y, random_state=42
    )

    print(f"Train size: {len(X_train)} | Test size: {len(X_test)}")
    print(f"Base rate in Train: {y_train.mean():.4f} | Test: {y_test.mean():.4f}")

    # Train XGBoost
    model = xgb.XGBClassifier(
        n_estimators=100,
        max_depth=4,
        learning_rate=0.05,
        random_state=42,
        eval_metric="logloss"
    )
    model.fit(X_train, y_train)

    # Evaluate
    preds = model.predict(X_test)
    probs = model.predict_proba(X_test)[:, 1]

    roc_auc = roc_auc_score(y_test, probs)
    pr_auc = average_precision_score(y_test, probs)

    print(f"Test ROC-AUC: {roc_auc:.4f}")
    print(f"Test PR-AUC (Average Precision): {pr_auc:.4f}")
    print("\nClassification Report:")
    print(classification_report(y_test, preds, labels=[0, 1], target_names=["Negative", "Positive"]))

    # SHAP Explainer
    print("Computing SHAP values...")
    explainer = shap.TreeExplainer(model)
    shap_values = explainer.shap_values(X_test)

    # Calculate mean absolute SHAP values for tabular printout
    mean_abs_shap = np.abs(shap_values).mean(axis=0)
    importance_df = pd.DataFrame({
        'feature': feature_cols,
        'mean_abs_shap': mean_abs_shap
    }).sort_values(by='mean_abs_shap', ascending=False)

    print("\nFeature Importance (Mean Absolute SHAP value):")
    for idx, row in importance_df.iterrows():
        print(f"  {row['feature']:<25}: {row['mean_abs_shap']:.6f}")

    # Generate SHAP Plot
    try:
        plt.figure(figsize=(10, 6))
        shap.summary_plot(shap_values, X_test, feature_names=feature_cols, show=False)
        plt.title(f"SHAP Feature Attribution: {model_name}")
        plt.tight_layout()
        plt.savefig(plot_output_path)
        plt.close()
        print(f"Saved SHAP summary plot to: {plot_output_path}")
    except Exception as e:
        print(f"Failed to generate SHAP plot: {str(e)}")

def run_multiclass_pipeline(X, y, feature_cols, model_name, plot_output_path):
    from sklearn.model_selection import train_test_split
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.20, stratify=y, random_state=42
    )

    print(f"Train size: {len(X_train)} | Test size: {len(X_test)}")
    classes, counts = np.unique(y_train, return_counts=True)
    print("Class distribution in Train:")
    for cls, cnt in zip(classes, counts):
        name = ["Rug (<= -80%)", "Dead (< 0%)", "Neutral (< 20%)", "Winner (>= 20%)"][cls]
        print(f"  Class {cls} ({name}): {cnt} ({cnt/len(y_train)*100:.1f}%)")

    # Train XGBoost Multiclass
    model = xgb.XGBClassifier(
        n_estimators=100,
        max_depth=4,
        learning_rate=0.05,
        random_state=42,
        objective="multi:softprob",
        num_class=4
    )
    model.fit(X_train, y_train)

    preds = model.predict(X_test)
    print("\nClassification Report:")
    print(classification_report(y_test, preds, labels=[0, 1, 2, 3], target_names=["Rug", "Dead", "Neutral", "Winner"]))

    # SHAP Explainer for Multiclass
    try:
        print("Computing SHAP values for Multiclass...")
        explainer = shap.TreeExplainer(model)
        shap_values = explainer.shap_values(X_test)

        # For multiclass, shap_values is a list of arrays (one per class)
        # or a 3D array of shape (samples, features, classes) depending on SHAP version
        if isinstance(shap_values, list):
            # Sum up absolute SHAP values across all classes to see overall importance
            mean_abs_shap = np.zeros(len(feature_cols))
            for c_idx in range(len(shap_values)):
                mean_abs_shap += np.abs(shap_values[c_idx]).mean(axis=0)
            mean_abs_shap /= len(shap_values)
        else:
            # 3D array case: mean over samples, then mean over classes
            mean_abs_shap = np.abs(shap_values).mean(axis=(0, 2))

        importance_df = pd.DataFrame({
            'feature': feature_cols,
            'mean_abs_shap': mean_abs_shap
        }).sort_values(by='mean_abs_shap', ascending=False)

        print("\nOverall Multiclass Feature Importance (Mean Absolute SHAP value):")
        for idx, row in importance_df.iterrows():
            print(f"  {row['feature']:<25}: {row['mean_abs_shap']:.6f}")

        # Plot SHAP for the "Winner" class (Class 3)
        plt.figure(figsize=(10, 6))
        if isinstance(shap_values, list):
            shap.summary_plot(shap_values[3], X_test, feature_names=feature_cols, show=False)
        else:
            shap.summary_plot(shap_values[:, :, 3], X_test, feature_names=feature_cols, show=False)
        plt.title("SHAP Feature Attribution (Winner Class)")
        plt.tight_layout()
        plt.savefig(plot_output_path)
        plt.close()
        print(f"Saved SHAP Multiclass Winner plot to: {plot_output_path}")

    except Exception as e:
        print(f"Failed to generate SHAP Multiclass plot: {str(e)}")

if __name__ == "__main__":
    train_explainer()
