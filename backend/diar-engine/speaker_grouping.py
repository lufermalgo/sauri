"""How the speaker pipeline groups voice fragments into speakers, shared by the Core ML and ONNX pipelines.

Senko picks the grouping by length: spectral clustering below 20 minutes, UMAP + HDBSCAN above. The two need different
settings, so both pipelines are tuned here after they are built (rules/DECISIONS.md, D-015).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # numpy is loaded with the speaker models, not when the service module is imported
    import numpy as np

# Below 20 minutes: join two groups when their voices are at least this similar. Senko's 0.875 splits one person who
# speaks in short turns into several speakers; 0.78 joins them.
SHORT_MERGE_COSINE = 0.78
# 20 minutes and longer: UMAP + HDBSCAN already keeps one person together, and 0.78 there joins different people
# whose voices sit between 0.78 and 0.85 into one speaker.
LONG_MERGE_COSINE = 0.85
# A fixed seed: the same recording gives the same speakers every time it is processed.
UMAP_SEED = 0
NOISE = -1


def assign_noise_to_nearest(labels: np.ndarray, embeddings: np.ndarray) -> np.ndarray:
    """Give each fragment HDBSCAN left unassigned to the speaker whose average voice it is closest to.

    Left as they are, those fragments form one extra "speaker" made of pieces of every voice, which then pulls real
    speakers into it when groups are joined.
    """
    import numpy as np

    labels = np.asarray(labels).copy()
    noise = labels == NOISE
    if not noise.any():
        return labels
    speakers = np.unique(labels[~noise])
    if speakers.size == 0:
        return np.zeros_like(labels)
    centers = np.stack([embeddings[labels == speaker].mean(axis=0) for speaker in speakers])
    fragments = embeddings[noise]
    similarity = _unit(fragments) @ _unit(centers).T
    labels[noise] = speakers[similarity.argmax(axis=1)]
    return labels


def _unit(vectors: np.ndarray) -> np.ndarray:
    import numpy as np

    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1, norms)


class SeededUmapHdbscan:
    """Senko's UMAP + HDBSCAN step with a fixed seed and no leftover "noise" speaker."""

    def __init__(self, original: Any) -> None:
        self.n_neighbors = original.n_neighbors
        self.n_components = original.n_components
        self.min_samples = original.min_samples
        self.min_cluster_size = original.min_cluster_size
        self.metric = original.metric

    def __call__(self, embeddings: np.ndarray) -> np.ndarray:
        import hdbscan  # type: ignore[import-not-found]
        import umap  # type: ignore[import-not-found]

        reduced = umap.UMAP(
            n_neighbors=self.n_neighbors,
            min_dist=0.0,
            n_components=min(self.n_components, embeddings.shape[0] - 2),
            metric=self.metric,
            random_state=UMAP_SEED,
        ).fit_transform(embeddings)
        labels = hdbscan.HDBSCAN(min_samples=self.min_samples, min_cluster_size=self.min_cluster_size).fit_predict(
            reduced
        )
        return assign_noise_to_nearest(labels, embeddings)


def tune(pipeline: Any) -> Any:
    """Apply Sauri's grouping settings to a built Senko ``Diarizer`` or ``OnnxDiarizer``."""
    pipeline.spectral_cluster.mer_cos = SHORT_MERGE_COSINE
    long_grouping = pipeline.umap_hdbscan_cluster
    long_grouping.mer_cos = LONG_MERGE_COSINE
    long_grouping.cluster = SeededUmapHdbscan(long_grouping.cluster)
    return pipeline
