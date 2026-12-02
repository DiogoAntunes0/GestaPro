package com.example.CoreCommerce.service;

import com.example.CoreCommerce.entity.RefreshToken;
import com.example.CoreCommerce.entity.Usuario;
import com.example.CoreCommerce.repository.RefreshTokenRepository;
import com.example.CoreCommerce.repository.UsuarioRepository;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;

@Service
public class RefreshTokenService {

    private final RefreshTokenRepository refreshTokenRepository;
    private final UsuarioRepository usuarioRepository;
    private final SecureRandom secureRandom = new SecureRandom();

    @Value("${app.jwt.refresh-expiration-ms:1209600000}") // 14 dias
    private long refreshExpirationMs;

    public RefreshTokenService(RefreshTokenRepository refreshTokenRepository,
                               UsuarioRepository usuarioRepository) {
        this.refreshTokenRepository = refreshTokenRepository;
        this.usuarioRepository = usuarioRepository;
    }

    @Transactional
    public String criarRefreshToken(String email) {
        Usuario usuario = usuarioRepository.findByEmail(email);
        if (usuario == null) {
            throw new RuntimeException("Usuário não encontrado");
        }

        byte[] bytes = new byte[48];
        secureRandom.nextBytes(bytes);
        String tokenPuro = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);

        RefreshToken rt = new RefreshToken();
        rt.setUsuario(usuario);
        rt.setToken(hash(tokenPuro));
        rt.setDataExpiracao(Instant.now().plusMillis(refreshExpirationMs));
        refreshTokenRepository.save(rt);

        return tokenPuro;
    }

    @Transactional
    public void revogar(String tokenPuro) {
        refreshTokenRepository.findByToken(hash(tokenPuro)).ifPresent(rt -> {
            if (rt.getDataRevogacao() == null) {
                rt.setDataRevogacao(Instant.now());
            }
        });
    }

    /** Logout de todos os dispositivos. */
    @Transactional
    public void revogarTodos(String email) {
        Usuario usuario = usuarioRepository.findByEmail(email);
        if (usuario != null) {
            refreshTokenRepository.revogarTodosDoUsuario(usuario, Instant.now());
        }
    }

    @Transactional(readOnly = true)
    public RefreshToken validar(String tokenPuro) {
        RefreshToken rt = refreshTokenRepository.findByToken(hash(tokenPuro))
                .orElseThrow(() -> new RuntimeException("Refresh token inválido"));

        if (rt.getDataRevogacao() != null || rt.getDataExpiracao().isBefore(Instant.now())) {
            throw new RuntimeException("Refresh token expirado ou revogado");
        }
        return rt;
    }

    private String hash(String token) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256")
                    .digest(token.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(d);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}