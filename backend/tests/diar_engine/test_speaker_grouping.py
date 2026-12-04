"""Speaker grouping settings shared by the Core ML and ONNX speaker pipelines (synthetic voice embeddings only)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

np = pytest.importorskip("numpy")

import speaker_grouping  # noqa: E402  (after the optional-dependency guard)


def _voices(centers: list[np.ndarray], per_voice: int, spread: float, seed: int = 0) -> tuple[np.ndarray, np.ndarray]:
    """Synthetic 192-d embeddings: ``per_voice`` fragments scattered around each voice centre."""
    rng = np.random.default_rng(seed)
    points, labels = [], []
    for index, center in enumerate(centers):
        points.append(center + spread * rng.standard_normal((per_voice, center.shape[0])))
        labels += [index] * per_voice
    return np.vstack(points).astype(np.float32), np.array(labels)


def _two_similar_voices(cosine: float) -> list[np.ndarray]:
    """Two unit voice centres whose cosine similarity is exactly ``cosine``."""
    first = np.zeros(192)
    first[0] = 1.0
    second = np.zeros(192)
    second[0], second[1] = cosine, np.sqrt(1 - cosine**2)
    return [first, second]


def test_noise_fragments_join_the_nearest_speaker() -> None:
    embeddings, truth = _voices(_two_similar_voices(0.2), per_voice=20, spread=0.05)
    labels = truth.copy()
    labels[[3, 25]] = speaker_grouping.NOISE

    assigned = speaker_grouping.assign_noise_to_nearest(labels, embeddings)

    assert speaker_grouping.NOISE not in assigned
    assert assigned.tolist() == truth.tolist()


def test_only_noise_becomes_one_speaker() -> None:
    embeddings, _ = _voices(_two_similar_voices(0.2), per_voice=3, spread=0.05)
    labels = np.full(embeddings.shape[0], speaker_grouping.NOISE)

    assert speaker_grouping.assign_noise_to_nearest(labels, embeddings).tolist() == [0] * embeddings.shape[0]


def test_labels_without_noise_are_left_alone() -> None:
    embeddings, truth = _voices(_two_similar_voices(0.2), per_voice=4, spread=0.05)

    assert speaker_grouping.assign_noise_to_nearest(truth, embeddings).tolist() == truth.tolist()


def test_tune_sets_short_and_long_grouping() -> None:
    original = SimpleNamespace(n_neighbors=40, n_components=60, min_samples=20, min_cluster_size=10, metric="cosine")
    pipeline = SimpleNamespace(
        spectral_cluster=SimpleNamespace(mer_cos=0.875, cluster=object()),
        umap_hdbscan_cluster=SimpleNamespace(mer_cos=0.875, cluster=original),
    )

    assert speaker_grouping.tune(pipeline) is pipeline

    assert pipeline.spectral_cluster.mer_cos == speaker_grouping.SHORT_MERGE_COSINE == 0.78
    assert pipeline.umap_hdbscan_cluster.mer_cos == speaker_grouping.LONG_MERGE_COSINE == 0.85
    seeded = pipeline.umap_hdbscan_cluster.cluster
    assert isinstance(seeded, speaker_grouping.SeededUmapHdbscan)
    assert (seeded.n_neighbors, seeded.n_components, seeded.min_samples, seeded.min_cluster_size, seeded.metric) == (
        40, 60, 20, 10, "cosine",
    )


def test_two_people_with_close_voices_stay_two_speakers_in_a_long_meeting() -> None:
    """Regression: a long meeting joined two people whose voices are 0.80 alike, and dropped one of them."""
    pytest.importorskip("sklearn")
    pytest.importorskip("umap")
    pytest.importorskip("hdbscan")
    from onnx_diarizer.clustering import CommonClustering

    embeddings, truth = _voices(_two_similar_voices(0.80), per_voice=150, spread=0.02, seed=1)
    config = {"cluster_type": "umap_hdbscan", "n_neighbors": 40, "n_components": 60, "min_samples": 20,
              "min_cluster_size": 10, "metric": "cosine"}
    before = CommonClustering(mer_cos=0.78, **config)
    after = speaker_grouping.tune(SimpleNamespace(
        spectral_cluster=SimpleNamespace(mer_cos=None),
        umap_hdbscan_cluster=CommonClustering(mer_cos=0.78, **config),
    )).umap_hdbscan_cluster

    assert len(np.unique(before(embeddings.copy()))) == 1
    labels = after(embeddings.copy())
    assert len(np.unique(labels)) == 2
    # Each person is one speaker, and the same speaker every run.
    assert all(len(np.unique(labels[truth == person])) == 1 for person in (0, 1))
    assert labels.tolist() == after(embeddings.copy()).tolist()
