An app folder with no manifests. Publishing it (with `--allow-empty`) leaves the bucket holding
only the generator's marker file: the intended "no apps" state, which Flux applies as "nothing",
unlike a wiped bucket, which it refuses.
